import { encrypt, decrypt, md5 } from '../../services/encryption';
import { moment, formatDateTime } from '../../services/datetime';
import { successResponse, unauthorizedResponse, Iresponse } from '../../services/response';
import getEmployeesModel from '../../management-mongo-schema/employee';
import { listAssignments } from '../employee-branch';
import { registerOrTouchDevice, TDeviceInfoInput } from '../employee-device';
export interface ILoginParams {
    user_name: string,
    password: string,
    branch_id: number,
    IP: string,
    /** what the browser says about itself; the server issues the device_id, the client only echoes one back */
    device?: TDeviceInfoInput,
}
type LoginResponse = {
    token: string,
    emp_id: number,
    emp_code: string,
    first_name: string,
    last_name: string,
    photo: string,
    mob_no: number,
    email_id: string,
    status: string,
    branch_id: number,
    branch_name: string,
    branch_dist: string,
    branch_state: string,
    branch_location: string,
    //the home branch, which is not always the branch signed in to
    primary_branch_id: number,
    //how many branches this employee may work in; the header only shows a switcher when it is > 1
    assigned_branch_count: number,
    //the server-issued id of the device signed in from, for the client to keep and echo next time
    device_id: string,
    device_status: string,
    dept_id: number,
    dept_name: string,
    dept_code: string,
    sales_role: string,
}
export const login = async (params: ILoginParams): Promise<Iresponse<LoginResponse | null>> => {
    //The requested branch is matched against employee_branch, not against employee.branch_id, so an
    //employee assigned to several branches can sign in to any of them. The branch chosen here is
    //the one the token is minted for; switch-branch mints a new token for another assigned branch.
    //employee.branch_id is still selected as the primary/home branch, but it no longer gates login.
    let employee: any = await DB.get_row(`select employee.*,branch.name as branch_name,branch.district as branch_dist,branch.state as branch_state,branch.location as branch_location,dept.name as dept_name,dept.department_code as dept_code from (
        select id as emp_id,first_name,last_name,emp_code,branch_id as primary_branch_id,department_id as dept_id,photo,mobile_no as mob_no,email_id,status from employee where username=? and password=?
        ) as employee
        join employee_branch on employee_branch.emp_id=employee.emp_id and employee_branch.branch_id=? and employee_branch.status='active'
        join branch on employee_branch.branch_id=branch.id
        join department as dept on employee.dept_id=dept.id`, [params.user_name, md5(params.password), params.branch_id]);
    if (employee) {
        //branch_id of the session is the branch signed in to, which may not be the home branch
        employee.branch_id = params.branch_id;
    }
    if (employee && employee.status !== 'active') {
        //without this a deactivated employee logs in, gets force-logged-out by the session check, and loops
        return unauthorizedResponse("Your account has been deactivated. Please contact your branch manager.");
    }
    if (employee) {
        // Read sales_role from MongoDB so the dashboard knows the rep's role within the sales team
        const EmployeesModel = getEmployeesModel();
        const empDoc = await EmployeesModel
            .findOne({ emp_id: employee.emp_id })
            .select('sales_role')
            .lean() as any;
        const sales_role: string = empDoc?.sales_role ?? '';
        const assignedBranches = await listAssignments(employee.emp_id);
        //Record the device before minting the key, so the key can carry its id. Signing in is always
        //allowed: a restricted employee gets a working key and is stopped at the first gated request
        //instead, which leaves them able to reach the screen that asks their manager for access.
        //A device is registered per employee and counts in all of their branches.
        const device = await registerOrTouchDevice(employee.emp_id, params.device || {}, params.IP);

        let token = encrypt(JSON.stringify({
            log_ip: params.IP,
            eid: employee.emp_id,
            ec: employee.emp_code,
            es: employee.status,
            bid: employee.branch_id,
            did: employee.dept_id,
            dc: employee.dept_code,
            sr: sales_role,
            mob: employee.mob_no,
            bs: employee.branch_state,
            bd: employee.branch_dist,
            dv: device.device_id,
            gt: formatDateTime(moment()),
        }))
        let result: LoginResponse = {
            token: token,
            emp_id: employee.emp_id,
            emp_code: employee.emp_code,
            first_name: employee.first_name,
            last_name: employee.last_name,
            photo: employee.photo,
            mob_no: employee.mob_no,
            email_id: employee.email_id,
            status: employee.status,
            branch_id: employee.branch_id,
            branch_name: employee.branch_name,
            branch_dist: employee.branch_dist,
            branch_state: employee.branch_state,
            branch_location: employee.branch_location,
            primary_branch_id: employee.primary_branch_id,
            assigned_branch_count: assignedBranches.length,
            device_id: device.device_id,
            device_status: device.status,
            dept_id: employee.dept_id,
            dept_name: employee.dept_name,
            dept_code: employee.dept_code,
            sales_role,
        };
        return successResponse(result)
    } else {
        return unauthorizedResponse("Invalid login credentials");
    }
}
