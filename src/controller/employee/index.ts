import { Request, Response } from "express";
import Joi from "joi";
import { existsSync, mkdirSync, unlinkSync } from "fs";
import { serviceNotAcceptable, successResponse, unauthorizedResponse } from "../../services/response";
import { get_current_datetime } from "../../services/datetime";
import { md5 } from "../../services/encryption";
import getEmployeesModel from "../../management-mongo-schema/employee";
import { FormdataRequest } from '../../types';
import { uploadFileToServer } from "../../services/file-upload";
import { getCityCacheDir } from "../../services/cache-file";
import { user_profile_pic_path,employee_document_path } from "../../constants";
import { Types } from "mongoose";
import { encrypt } from "../../services/encryption";
import { listAssignments, getAssignment, addAssignment, removeAssignment, setBranchManager as setBranchManagerOfBranch } from "../../model/employee-branch";
const reqestParsms = {
    employeeList: Joi.object({
        branch_id: Joi.number().optional().allow(""),
        dept_code: Joi.string().valid('', 'SALES', 'MKT', 'OPS', 'HR', 'TECH').optional().allow(""),
        status: Joi.string().valid('', 'active', 'in_active').optional().allow("")
    }),
    addEmployee: Joi.object({
        first_name: Joi.string().required(),
        last_name: Joi.string().required(),
        email_id: Joi.string().email().required(),
        mobile_no: Joi.string().required(),
        department_code: Joi.string().required(),
        sales_role: Joi.string().valid('admin', 'sales_manager', 'sales_rep').allow('').optional(),
        designation: Joi.string().required(),
        state: Joi.string().required(),
        city: Joi.string().required(),
        location: Joi.string().required(),
        gender: Joi.string().valid('male', 'female').required(),
        username: Joi.string().required(),
        password: Joi.string().required(),
        reporter_emp_id: Joi.number().required(),
        join_date: Joi.string().allow(''),
        //extra branches beyond the adder's own, which becomes the primary
        branch_ids: Joi.array().items(Joi.number()).optional()
    }),
    assignBranches: Joi.object({
        emp_code: Joi.string().required(),
        branch_ids: Joi.array().items(Joi.number()).min(1).required()
    }),
    removeBranch: Joi.object({
        emp_code: Joi.string().required(),
        branch_id: Joi.number().required()
    }),
    uploadEmployeeDocument: Joi.object({
        document_name: Joi.string().required(),
        emp_code: Joi.string().required(),
        document_type: Joi.string().required(),
    })
}
const employeeController = {
    employeeList: async (req: Request, res: Response) => {
        const { error, value } = reqestParsms.employeeList.validate(req.query);
        if (error) {
            return res.status(400).json({ success: false, message: error.details[0].message });
        }
        const { query } = req;
        const { emp_info } = res.locals
        if (!emp_info) {
            res.json(serviceNotAcceptable("Employee information not found"));
            return;
        }
        //Joined through employee_branch, so an employee assigned to this branch appears in its list
        //whether or not it is their home branch. is_branch_manager and is_primary come off the
        //assignment, so the badges describe the employee's standing in THIS branch: someone who
        //manages branch A and also works in B shows as manager in A's list only.
        //employee.status is spelled out: employee_branch has a status column too, and an unqualified
        //one makes the whole query fail as ambiguous - which get_rows reports as an empty list, so
        //the page shows "no employees" rather than an error
        let q = "select employee.id, employee.emp_code, concat(first_name, ' ', last_name) as name, email_id as email, mobile_no as mobile, department_id, designation, employee.status, photo, employee_branch.is_branch_manager, employee_branch.is_primary, employee_branch.branch_id, department.name as department,department.department_code from employee join employee_branch on employee_branch.emp_id=employee.id and employee_branch.status='active' join department on employee.department_id=department.id where employee_branch.branch_id=?";
        let params = [];
        if (query.branch_id) {
            params.push(<string>query.branch_id);
        } else {
            params.push(emp_info?.branch_id)
        }
        if (query.dept_code) {
            q += " and department.department_code=?";
            params.push(<string>query.dept_code);
        }
        if (query.status) {
            q += " and employee.status=?";
            params.push(<string>query.status);
        }
        let employees = await DB.get_rows(q, params);
        res.json({ success: true, data: employees });
    },
    addEmployee: async (req: Request, res: Response) => {
        const { error, value } = reqestParsms.addEmployee.validate(req.body);
        if (error) {
            return res.status(400).json({ success: false, message: error.details[0].message });
        }
        const { tokenInfo, emp_info } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body } = req;
        let employee = await DB.get_row("select id from employee where mobile_no=?", [body.mobile_no]);
        if (employee) {
            serviceNotAcceptable("Employee with this mobile number already exists", res);
            return;
        }
        //Login used to match username together with branch_id, so the same username could exist once
        //per branch. It now matches on username alone - it has to, since an employee signs in to any
        //of their branches - which makes a duplicate username ambiguous at login. Reject it here.
        let existingUsername = await DB.get_row("select id from employee where username=?", [body.username]);
        if (existingUsername) {
            serviceNotAcceptable("This username is already taken", res);
            return;
        }
        let department = await DB.get_row<{ id: number, name: string, department_code: string }>("select * from department where department_code=?", [body.department_code]);
        if (!department) {
            serviceNotAcceptable("Department not found", res);
            return;
        }
        let now = get_current_datetime();
        let join_date = body.join_date ? body.join_date : now;
        let insertRes: any = await DB.query("insert into employee set first_name=?, last_name=?, email_id=?, mobile_no=?,emp_code='', department_id=?, branch_id=?, password=?, username=?, status=?, reporting_emp_id=?, designation=?,gender=?", [body.first_name, body.last_name, body.email_id, body.mobile_no, department.id, tokenInfo.bid, md5(body.password), body.username, 'in_active', body.reporter_emp_id, body.designation, body.gender], true);
        if (insertRes.affectedRows > 0) {
            let reportingEmployeeDetail: any = {};
            if (body.reporter_emp_id) {
                reportingEmployeeDetail = await DB.get_row("select emp_code, first_name,last_name, mobile_no, email_id from employee where id=?", [body.reporter_emp_id]);
            }
            let emp_code = department.department_code + String(insertRes.insertId).padStart(6, '0');
            const EmployeesModel = getEmployeesModel();
            EmployeesModel.create({
                emp_id: insertRes.insertId,
                emp_code: emp_code,
                branch_id: tokenInfo.bid,
                department_code: department.department_code,
                name: body.first_name + " " + body.last_name,
                email: body.email_id,
                phone: body.mobile_no,
                join_date: join_date,
                sales_role: body.sales_role || '',
                is_active: false, // starts inactive; set to true via activateEmployee
                reporting_employee: { emp_id: body.reporter_emp_id, emp_code: reportingEmployeeDetail.emp_code, name: reportingEmployeeDetail.first_name + " " + reportingEmployeeDetail.last_name, mobile_no: reportingEmployeeDetail.mobile_no, email_id: reportingEmployeeDetail.email_id },
                permanent_address: { state: body.state, city: body.city, address: body.location },
                documents: [],
                profile_change_log: [{
                    time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: emp_info.first_name }, message: `Employee created with name ${body.first_name} ${body.last_name}(${emp_code})`
                }]
            });
            DB.query("update employee set emp_code=? where id=?", [emp_code, insertRes.insertId]);
            DB.query("insert into employee_detail set emp_id=?,register_date=?", [insertRes.insertId, join_date]);
            //The home branch assignment. Written immediately after the employee row and awaited,
            //because without it the employee has no branch and cannot log in anywhere - this schema
            //is MyISAM, so there is no transaction to roll the employee row back with if it fails.
            await addAssignment({
                emp_id: insertRes.insertId,
                branch_id: tokenInfo.bid,
                is_primary: true,
                assigned_by: emp_info.id,
            });
            //any further branches the form asked for; the home branch above stays the primary
            if (Array.isArray(body.branch_ids)) {
                for (const extra_branch_id of body.branch_ids) {
                    if (Number(extra_branch_id) === Number(tokenInfo.bid)) continue;
                    await addAssignment({
                        emp_id: insertRes.insertId,
                        branch_id: Number(extra_branch_id),
                        assigned_by: emp_info.id,
                    });
                }
            }
            let user = await DB.get_row("select id from users where mobile=?", [body.mobile_no]);
            if (!user) {
                let userRes:any = await DB.query("insert into users set firstname=?,lastname=?,mobile=?,email=?,city=?,state=?,location=?,gender=?,user_type=?,emp_id=?", [body.first_name, body.last_name, body.mobile_no, body.email_id, body.city, body.state, body.location, body.gender, 'user', insertRes.insertId],true);
                DB.query("insert into user_detail set user_id=?,signup_date=?", [userRes.insertId, now],true);
            }
            res.json(successResponse({ emp_id: insertRes.insertId }, "Employee added successfully"));
        } else {
            serviceNotAcceptable("Failed to add employee", res);
        }
    },
    employeeDetail: async (req: Request, res: Response) => {
        let emp_code = <string>req.query.emp_code;
        if (!emp_code) {
            serviceNotAcceptable("Employee code is required", res);
            return;
        }
        let EmployeeDetail = getEmployeesModel();
        const employeeDoc = await EmployeeDetail.findOne({ emp_code: emp_code })
        let employee = await DB.get_row<{ id: number }>("select employee.id, employee.emp_code, first_name, last_name, email_id as email, mobile_no as mobile, department_id, designation,gender, status, photo, employee.branch_id, employee.is_branch_manager,department.name as department,department.department_code,employee_detail.register_date as join_date,branch.name as branch_name,branch.state as branch_state,branch.district as branch_district,branch.location as branch_location from employee join department on employee.department_id=department.id join branch on employee.branch_id=branch.id left join employee_detail on employee.id=employee_detail.emp_id where employee.emp_code=?", [emp_code]);
        if (employee) {
            let reportees = await DB.get_rows("select emp_code, concat(first_name, ' ', last_name) as name,status,designation from employee where reporting_emp_id=?", [employee.id]);
            //every branch this employee may work in, each saying whether it is the home branch and
            //whether they manage it; the page renders this instead of one is_branch_manager flag
            let branches = await listAssignments(employee.id);
            res.json(successResponse({ ...employee, reportees: reportees, branches: branches, sales_role: employeeDoc?.sales_role ?? '', permanent_address: employeeDoc?.permanent_address, reporting_employee: employeeDoc?.reporting_employee, documents: employeeDoc?.documents }, "Employee details fetched successfully"));
        } else {
            serviceNotAcceptable("Employee not found", res);
        }
    },
    updateSalesRole: async (req: Request, res: Response) => {
        const schema = Joi.object({
            emp_code: Joi.string().required(),
            sales_role: Joi.string().valid('admin', 'sales_manager', 'sales_rep').required(),
        });
        const { error } = schema.validate(req.body);
        if (error) return res.status(400).json({ success: false, message: error.details[0].message });
        const { emp_info, tokenInfo } = res.locals;
        if (!tokenInfo || !emp_info) { unauthorizedResponse("permission denied", res); return; }
        const { body } = req;
        const EmployeesModel = getEmployeesModel();
        const result = await EmployeesModel.updateOne(
            { emp_code: body.emp_code },
            { $set: { sales_role: body.sales_role, updated_at: new Date() } }
        );
        if (result.matchedCount === 0) { serviceNotAcceptable("Employee not found", res); return; }
        res.json(successResponse({}, "Sales role updated successfully"));
    },
    departmentList: async (_req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        let departments = await DB.get_rows("select id,name,department_code from department order by name", []);
        res.json(successResponse(departments, "Department list fetched successfully"));
    },
    updateDepartment: async (req: Request, res: Response) => {
        const schema = Joi.object({
            emp_code: Joi.string().required(),
            department_code: Joi.string().required(),
        });
        const { error } = schema.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body } = req;
        let employee = await DB.get_row<{ id: number, department_id: number }>("select id,department_id from employee where emp_code=?", [body.emp_code]);
        if (!employee) { serviceNotAcceptable("Employee not found", res); return; }
        let department = await DB.get_row<{ id: number, name: string, department_code: string }>("select id,name,department_code from department where department_code=?", [body.department_code]);
        if (!department) { serviceNotAcceptable("Department not found", res); return; }
        let now = get_current_datetime();
        await DB.query("update employee set department_id=? where id=?", [department.id, employee.id]);
        const EmployeesModel = getEmployeesModel();
        //emp_code carries the old department prefix but is left untouched, it is the key other
        //collections and the mongo document itself are looked up by
        await EmployeesModel.updateOne({ emp_code: body.emp_code }, {
            $set: { department_code: department.department_code, updated_at: new Date() },
            $push: { profile_change_log: { time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: `${emp_info.first_name}` }, message: `Department changed to ${department.name}` } }
        });
        res.json(successResponse({ department: department.name, department_code: department.department_code }, "Department updated successfully"));
    },
    changeReportingEmployee: async (req: Request, res: Response) => {
        let emp_code = <string>req.body.emp_code;
        let new_reporter_emp_id = <number>req.body.new_reporter_emp_id;
        if (!emp_code || !new_reporter_emp_id) {
            serviceNotAcceptable("Employee code and new reporter employee id are required", res);
            return;
        }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        let employee = await DB.get_row<{ id: number, first_name: string, last_name: string, emp_code: string, mobile_no: string, email_id: string }>("select id,emp_code, first_name,last_name, mobile_no, email_id from employee where emp_code=?", [emp_code]);
        const reporter_detail = await DB.get_row<{ emp_code: string, first_name: string, last_name: string, mobile_no: string, email_id: string }>("select emp_code, first_name,last_name, mobile_no, email_id from employee where id=?", [new_reporter_emp_id])

        if (!employee || !reporter_detail) {
            serviceNotAcceptable("Employee not found", res);
            return;
        }
        let now = get_current_datetime();
        await DB.query("update employee set reporting_emp_id=? where id=?", [new_reporter_emp_id, employee.id]);
        const EmployeesModel = getEmployeesModel();
        await EmployeesModel.updateOne({ emp_code: emp_code }, {
            $set: {
                reporting_employee: {
                    emp_id: new_reporter_emp_id,
                    emp_code: reporter_detail.emp_code,
                    name: `${reporter_detail.first_name} ${reporter_detail.last_name}`,
                    mobile_no: reporter_detail.mobile_no,
                    email_id: reporter_detail.email_id,
                }
            }, $push: { profile_change_log: { time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: `${emp_info.first_name}` }, message: `Reporting employee changed to ${reporter_detail.first_name} ${reporter_detail.last_name}` } }
        });
        res.json(successResponse({}, "Reporting employee changed successfully"));
    },

    /**
     * Make an employee the manager of one branch.
     *
     * The branch has to be named, because the employee may be assigned to several and the flag now
     * lives on the assignment: deriving it from employee.branch_id, as this did before, would
     * always pick their home branch. Defaults to the caller's active branch when not given, which
     * is what the staff list of a single branch wants.
     *
     * A branch keeps exactly one manager - the previous one is demoted - while the new manager
     * keeps any other branches they already manage. That is the whole point: one person, many
     * branches.
     */
    setBranchManager: async (req: Request, res: Response) => {
        let emp_code = <string>req.body.emp_code;
        if (!emp_code) {
            serviceNotAcceptable("Employee code is required", res);
            return;
        }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const branch_id = req.body.branch_id ? Number(req.body.branch_id) : emp_info.branch_id;
        let employee = await DB.get_row<{ id: number, branch_id: number, first_name: string, last_name: string }>("select id, branch_id, first_name, last_name from employee where emp_code=?", [emp_code]);
        if (!employee) {
            serviceNotAcceptable("Employee not found", res);
            return;
        }
        //they cannot manage a branch they are not assigned to
        const assignment = await getAssignment(employee.id, branch_id);
        if (!assignment) {
            serviceNotAcceptable("Employee is not assigned to this branch", res);
            return;
        }
        let now = get_current_datetime();
        await setBranchManagerOfBranch(employee.id, branch_id);
        const EmployeesModel = getEmployeesModel();
        await EmployeesModel.updateOne({ emp_code: emp_code }, {
            $push: { profile_change_log: { time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: `${emp_info.first_name}` }, message: `Marked as Branch Manager of ${assignment.branch_name}` } }
        });
        res.json(successResponse({ branch_id, branch_name: assignment.branch_name }, "Branch Manager updated successfully"));
    },

    activateEmployee: async (req: Request, res: Response) => {
        let emp_code = req.body.emp_code;
        if (!emp_code) {
            serviceNotAcceptable("Employee code is required", res);
            return;
        }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        let now = get_current_datetime();
        await DB.query("update employee set status='active' where emp_code=?", [emp_code]);
        const EmployeesModel = getEmployeesModel();
        await EmployeesModel.updateOne({ emp_code: emp_code }, {
            $set: { is_active: true, updated_at: new Date() },
            $push: { profile_change_log: { time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: `${emp_info.first_name}` }, message: `Profile activated` } }
        });
        res.json(successResponse({}, "Profile activated successfully"));
    },
    deActiveEmployee: async (req: Request, res: Response) => {
        let emp_code = req.body.emp_code;
        if (!emp_code) {
            serviceNotAcceptable("Employee code is required", res);
            return;
        }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        let now = get_current_datetime();
        await DB.query("update employee set status='in_active' where emp_code=?", [emp_code]);
        const EmployeesModel = getEmployeesModel();
        await EmployeesModel.updateOne({ emp_code: emp_code }, {
            $set: { is_active: false, updated_at: new Date() },
            $push: { profile_change_log: { time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: `${emp_info.first_name}` }, message: `Profile deactivated` } }
        });
        res.json(successResponse({}, "Profile deactivated successfully"));
    },
    /**
     * Add branches to an employee. Branches they already hold are left as they are, so this is
     * safe to call with the full list the form is showing. It only adds; removing is removeBranch,
     * which has guards this one does not need.
     */
    assignBranches: async (req: Request, res: Response) => {
        const { error } = reqestParsms.assignBranches.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body } = req;
        const employee = await DB.get_row<{ id: number, first_name: string, last_name: string }>("select id, first_name, last_name from employee where emp_code=?", [body.emp_code]);
        if (!employee) { serviceNotAcceptable("Employee not found", res); return; }
        //only real branches, so a bad id cannot create an assignment to a branch that does not exist
        const branches = await DB.get_rows<{ id: number, name: string }>("select id,name from branch where id in (?)", [body.branch_ids]);
        if (branches.length === 0) { serviceNotAcceptable("No valid branch found", res); return; }
        const now = get_current_datetime();
        const added: string[] = [];
        for (const branch of branches) {
            const existing = await getAssignment(employee.id, branch.id);
            if (existing) continue;
            await addAssignment({ emp_id: employee.id, branch_id: branch.id, assigned_by: emp_info.id });
            added.push(branch.name);
        }
        if (added.length > 0) {
            const EmployeesModel = getEmployeesModel();
            await EmployeesModel.updateOne({ emp_code: body.emp_code }, {
                $set: { updated_at: new Date() },
                $push: { profile_change_log: { time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: `${emp_info.first_name}` }, message: `Assigned to ${added.join(', ')} branch` } }
            });
        }
        const assignments = await listAssignments(employee.id);
        res.json(successResponse({ branches: assignments }, added.length > 0 ? `Assigned to ${added.join(', ')}` : "Already assigned to these branches"));
    },
    /**
     * Take a branch away from an employee.
     *
     * Two things are refused: the home branch, which employee.branch_id still points at and which
     * every branch-scoped query assumes exists, and the last remaining branch, since an employee
     * with no assignment cannot log in anywhere and would need a database fix to recover.
     *
     * The employee may still hold a token minted for this branch. It stops working on their next
     * request, because employeeValidation re-reads the assignment every time - which is exactly why
     * that check has to stay a lookup and not be taken from the token.
     */
    removeBranch: async (req: Request, res: Response) => {
        const { error } = reqestParsms.removeBranch.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body } = req;
        const employee = await DB.get_row<{ id: number }>("select id from employee where emp_code=?", [body.emp_code]);
        if (!employee) { serviceNotAcceptable("Employee not found", res); return; }
        const assignment = await getAssignment(employee.id, Number(body.branch_id));
        if (!assignment) { serviceNotAcceptable("Employee is not assigned to this branch", res); return; }
        if (assignment.is_primary === 1) {
            serviceNotAcceptable("Cannot remove the employee's home branch. Make another branch the home branch first.", res);
            return;
        }
        const assignments = await listAssignments(employee.id);
        if (assignments.length <= 1) {
            serviceNotAcceptable("An employee must be assigned to at least one branch", res);
            return;
        }
        const now = get_current_datetime();
        await removeAssignment(employee.id, Number(body.branch_id));
        const EmployeesModel = getEmployeesModel();
        await EmployeesModel.updateOne({ emp_code: body.emp_code }, {
            $set: { updated_at: new Date() },
            $push: { profile_change_log: { time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: `${emp_info.first_name}` }, message: `Removed from ${assignment.branch_name} branch` } }
        });
        res.json(successResponse({ branches: await listAssignments(employee.id) }, `Removed from ${assignment.branch_name} branch`));
    },
    /**
     * The branches the caller may work in, for the branch switcher in the header. Always derived
     * from the caller's own token, never from a parameter, so one employee cannot read another's
     * assignments.
     */
    myBranches: async (_req: Request, res: Response) => {
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const branches = await listAssignments(emp_info.id);
        res.json(successResponse({ branches, active_branch_id: emp_info.branch_id }, "Branch list fetched successfully"));
    },
    /**
     * Move the session to another of the caller's branches, by minting a fresh x-api-key for it.
     *
     * There is no server-side session to update: the key is an encrypted payload carrying the
     * branch, so switching means issuing a new one with a new bid and dropping the old. Only one
     * key is live at a time - the client overwrites the one it holds - which keeps exactly one
     * answer to "which branch is this employee acting in".
     *
     * The assignment and the employee's active status are both re-checked here. Trusting the
     * client's claim that it may have the branch would make this endpoint a way to mint a key for
     * any branch at all.
     */
    switchBranch: async (req: Request, res: Response) => {
        const schema = Joi.object({ branch_id: Joi.number().required() });
        const { error } = schema.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const { emp_info, tokenInfo, clientIp } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const branch_id = Number(req.body.branch_id);
        if (branch_id === emp_info.branch_id) {
            //already there, hand back the current key so the client has nothing to reconcile
            serviceNotAcceptable("You are already working in this branch", res);
            return;
        }
        const assignment = await getAssignment(emp_info.id, branch_id);
        if (!assignment) {
            unauthorizedResponse("You are not assigned to this branch", res);
            return;
        }
        const employee = await DB.get_row<{ status: string }>("select status from employee where id=?", [emp_info.id]);
        if (!employee || employee.status !== 'active') {
            unauthorizedResponse("Your account has been deactivated. Please contact your branch manager.", res);
            return;
        }
        //every other claim is carried over unchanged; only the branch and its state/district move
        const token = encrypt(JSON.stringify({
            ...tokenInfo,
            log_ip: clientIp || tokenInfo.log_ip,
            bid: assignment.branch_id,
            bs: assignment.branch_state,
            bd: assignment.branch_dist,
            gt: get_current_datetime(),
        }));
        res.json(successResponse({
            token,
            branch_id: assignment.branch_id,
            branch_name: assignment.branch_name,
            branch_dist: assignment.branch_dist,
            branch_state: assignment.branch_state,
            branch_location: assignment.branch_location,
        }, `Switched to ${assignment.branch_name} branch`));
    },
    sessionStatus: async (_req: Request, res: Response) => {
        const { emp_info } = res.locals;
        if (typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        let employee = await DB.get_row<{ status: string }>("select status from employee where id=?", [emp_info.id]);
        if (!employee) { unauthorizedResponse("invalid employee info", res); return; }
        res.json(successResponse({ status: employee.status }, "Session status fetched successfully"));
    },
    resetPassword: async (req: Request, res: Response) => {
        //same length bounds as the login validator, otherwise the new password could never be used to log in
        const schema = Joi.object({
            emp_code: Joi.string().required(),
            new_password: Joi.string().required().min(5).max(15),
        });
        const { error } = schema.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body } = req;
        let employee = await DB.get_row<{ id: number }>("select id from employee where emp_code=?", [body.emp_code]);
        if (!employee) { serviceNotAcceptable("Employee not found", res); return; }
        let now = get_current_datetime();
        await DB.query("update employee set password=? where id=?", [md5(body.new_password), employee.id]);
        const EmployeesModel = getEmployeesModel();
        await EmployeesModel.updateOne({ emp_code: body.emp_code }, {
            $set: { updated_at: new Date() },
            $push: { profile_change_log: { time: new Date(now), changed_by: { emp_id: emp_info.id, emp_code: emp_info.emp_code, name: `${emp_info.first_name}` }, message: `Password reset` } }
        });
        res.json(successResponse({}, "Password reset successfully"));
    },
    uploadProfilePicture: async (req: FormdataRequest, res: Response) => {
        const { body, files } = req;
        let emp_code = body.emp_code;
        if (!emp_code) {
            serviceNotAcceptable("Employee code is required", res);
            return;
        }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        if (!files || !files.profile_picture) {
            serviceNotAcceptable("Profile picture is required", res);
            return;
        }
        const profilePicture = Array.isArray(files.profile_picture) ? files.profile_picture[0] : files.profile_picture;
        let oldPath = profilePicture.filepath;
        let file_name = `${emp_code}.${profilePicture.mimetype?.split('/')[1]}`;
        let newPath = user_profile_pic_path + file_name;
        uploadFileToServer(oldPath, newPath);
        let employee = await DB.get_row<{ id: number }>("select id from employee where emp_code=?", [emp_code]);
        if (employee) {
            DB.query("update employee set photo=? where emp_code=?", [file_name, emp_code]);
            DB.query("update users set image=? where emp_id=?", [file_name, employee?.id]);
        }
        res.json(successResponse({ profile_pic: file_name }, "Profile picture uploaded successfully"));
    },
    uploadEmployeeDocument: async (req: FormdataRequest, res: Response) => {
        // Similar implementation as uploadProfilePicture but saving in documents array in employee document in MongoDB
        const { body, files } = req;
        const { error, value } = reqestParsms.uploadEmployeeDocument.validate(body);
        if (error) {
            return res.status(400).json({ success: false, message: error.details[0].message });
        }
        const { emp_info, tokenInfo } = res.locals;
        if (!emp_info || !tokenInfo) {
            unauthorizedResponse("permission denied! Please login to access", res);
        }
        if (!files || !files.document) {
            serviceNotAcceptable("Document file is required", res);
            return;
        }
        let now = get_current_datetime();
        const documentFile = Array.isArray(files.document) ? files.document[0] : files.document;
        let oldPath = documentFile.filepath;
        let file_name = `${body.emp_code}-${body.document_name.replace(/\s+/g, '-')}.${documentFile.mimetype?.split('/')[1]}`;
        let cacheDir =  employee_document_path+"/" + body.emp_code;
        if(!existsSync(cacheDir)){
            mkdirSync(cacheDir, { recursive: true });
        }
        let newPath = cacheDir + "/" + file_name;
        uploadFileToServer(oldPath, newPath);
        const EmployeeDetail = getEmployeesModel();
        await EmployeeDetail.updateOne({ emp_code: body.emp_code }, { $push: { documents: { name: body.document_name, type: body.document_type, file_name: file_name, uploaded_at: new Date(now),status: 'pending' } } });
        res.json(successResponse({ file_name: file_name }, "Document uploaded successfully"));
    },
    deleteDocument: async (req: Request, res: Response) => {
        let emp_code = req.body.emp_code as string;
        let document_id = req.body.document_id as string;
        let document_filename = req.body.document_filename as string;
        if (!emp_code || !document_id || !document_filename) {
            serviceNotAcceptable("Employee code, document id, and document filename are required", res);
            return;
        }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const EmployeeDetail = getEmployeesModel();
        await EmployeeDetail.updateOne({ emp_code: emp_code }, { $pull: { documents: { _id: new Types.ObjectId(document_id) } } });
        const filePath = `${employee_document_path}/${emp_code}/${document_filename}`;
        if (existsSync(filePath)) {
            unlinkSync(filePath);
        }
        res.json(successResponse({}, "Document deleted successfully")); 
    },
    deleteEmployee: async (req: Request, res: Response) => {
        let emp_id = <string>req.query.emp_id;
        if (!emp_id) {
            serviceNotAcceptable("Employee id is required", res);
            return;
        }
        await DB.query("delete from employee where id=?", [emp_id]);
        await DB.query("delete from employee_detail where emp_id=?", [emp_id]);
        //otherwise the assignments outlive the employee, and a later employee reusing the id would
        //inherit their branches
        await DB.query("delete from employee_branch where emp_id=?", [emp_id]);
        const userdetail = await DB.get_row<{ id: number }>("select id from users where emp_id=?", [emp_id]);
        if (userdetail) {
            await DB.query("delete from user_detail where user_id=?", [userdetail.id]);
        }
        await DB.query("delete from users where emp_id=?", [emp_id]);
        const EmployeesModel = getEmployeesModel();
        await EmployeesModel.deleteOne({ emp_id: emp_id });
        res.json(successResponse({}, "Employee deleted successfully"));
    },
}
export default employeeController;