/**
 * Device access: what the employee sees about their own device, and what a branch manager does
 * about it.
 *
 * Two audiences in one file. The employee's routes (myDeviceAccess, requestAccess, cancelRequest)
 * must keep working while the employee is blocked - they are registered with skipDeviceCheck -
 * because they are the way out of being blocked. The manager's routes are gated normally and check
 * isBranchManagerOf against the branch of the active session, so a manager administers the branch
 * they have switched to and no other.
 */
import { Request, Response } from "express";
import Joi from "joi";
import { successResponse, serviceNotAcceptable, unauthorizedResponse } from "../../services/response";
import { ILoggedinEmpInfo } from "../../types";
import { isBranchManagerOf, listAssignments, getAssignment } from "../../model/employee-branch";
import {
    getDevice, listDevices, approveDevice, blockDevice, getActiveGrant, listMyRequests,
    listPendingRequests, getRequest, getPendingRequest, createRequest, reviewRequest, deviceAccessBlock,
} from "../../model/employee-device";

//A manager can grant at most one working day at a time. Anything longer should be a change of
//allowed_device, not a string of temporary grants.
const MAX_GRANT_HOURS = 12;

const requestParams = {
    requestAccess: Joi.object({
        reason: Joi.string().max(300).allow('').optional(),
        requested_hours: Joi.number().integer().min(1).max(MAX_GRANT_HOURS).required(),
    }),
    reviewRequest: Joi.object({
        request_id: Joi.number().required(),
        approve: Joi.boolean().required(),
        //what the manager actually grants, which need not be what was asked for
        hours: Joi.number().integer().min(1).max(MAX_GRANT_HOURS).optional(),
        note: Joi.string().max(300).allow('').optional(),
    }),
    deviceAction: Joi.object({
        emp_code: Joi.string().required(),
        device_id: Joi.string().guid().required(),
    }),
    setAllowedDevice: Joi.object({
        emp_code: Joi.string().required(),
        branch_id: Joi.number().optional(),
        allowed_device: Joi.string().valid('any', 'mobile', 'desktop').required(),
    }),
};

const employeeOf = (res: Response): ILoggedinEmpInfo => res.locals.emp_info as ILoggedinEmpInfo;

/** Both the caller's identity and that they manage the branch they are acting in. */
const requireBranchManager = async (res: Response): Promise<ILoggedinEmpInfo | null> => {
    const { emp_info, tokenInfo } = res.locals;
    if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
        unauthorizedResponse("permission denied! Please login to access", res);
        return null;
    }
    const isManager = await isBranchManagerOf(emp_info.id, emp_info.branch_id);
    if (!isManager) {
        unauthorizedResponse("Only the branch manager can do this", res);
        return null;
    }
    return emp_info;
}

const employeeDeviceController = {
    /**
     * What the employee's own device is allowed to do here. Reachable while blocked, so the UI can
     * explain the block and offer to ask for access rather than showing a dead end.
     */
    myDeviceAccess: async (_req: Request, res: Response) => {
        const emp_info = employeeOf(res);
        if (!emp_info) { unauthorizedResponse("permission denied! Please login to access", res); return; }
        const device_id = emp_info.device_id || '';
        const allowed_device = emp_info.allowed_device || 'any';
        const [device, grant, pendingRequest, block] = await Promise.all([
            device_id ? getDevice(emp_info.id, device_id) : Promise.resolve(null),
            device_id ? getActiveGrant(emp_info.id, device_id, emp_info.branch_id) : Promise.resolve(null),
            device_id ? getPendingRequest(emp_info.id, device_id, emp_info.branch_id) : Promise.resolve(null),
            //the same call the middleware makes, so what the employee is told matches what is
            //enforced instead of the UI re-deriving the rule and the two drifting apart
            deviceAccessBlock({ emp_id: emp_info.id, branch_id: emp_info.branch_id, device_id, allowed_device }),
        ]);
        res.json(successResponse({
            allowed: block === null,
            block_reason: block?.reason || null,
            block_message: block?.message || '',
            allowed_device,
            device_id,
            device_status: device?.status || 'unknown',
            device_label: device?.device_label || '',
            device_type: device?.device_type || '',
            active_grant: grant ? { valid_from: grant.valid_from, valid_until: grant.valid_until } : null,
            pending_request: pendingRequest ? { id: pendingRequest.id, requested_on: pendingRequest.requested_on, requested_hours: pendingRequest.requested_hours } : null,
            max_hours: MAX_GRANT_HOURS,
        }, "Device access fetched successfully"));
    },

    /**
     * Ask the branch manager for a few hours from this device.
     *
     * Scoped to the branch of the active session: the manager who reviews it is that branch's, and
     * the grant works there only. An employee who needs it in two branches raises two requests.
     */
    requestAccess: async (req: Request, res: Response) => {
        const { error } = requestParams.requestAccess.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const emp_info = employeeOf(res);
        if (!emp_info) { unauthorizedResponse("permission denied! Please login to access", res); return; }
        const device_id = emp_info.device_id || '';
        if (!device_id) {
            serviceNotAcceptable("This session has no device registered. Please sign in again.", res);
            return;
        }
        //a blocked device is the manager's deliberate decision; asking again should not undo it
        const device = await getDevice(emp_info.id, device_id);
        if (device?.status === 'blocked') {
            serviceNotAcceptable("This device has been blocked by your branch manager.", res);
            return;
        }
        const existing = await getPendingRequest(emp_info.id, device_id, emp_info.branch_id);
        if (existing) {
            serviceNotAcceptable("You already have a request waiting for approval.", res);
            return;
        }
        await createRequest({
            emp_id: emp_info.id,
            branch_id: emp_info.branch_id,
            device_id,
            reason: req.body.reason || '',
            requested_hours: Number(req.body.requested_hours),
        });
        res.json(successResponse({}, "Access request sent to your branch manager"));
    },

    /** The employee's own request history in this branch. */
    myAccessRequests: async (_req: Request, res: Response) => {
        const emp_info = employeeOf(res);
        if (!emp_info) { unauthorizedResponse("permission denied! Please login to access", res); return; }
        const requests = await listMyRequests(emp_info.id, emp_info.branch_id);
        res.json(successResponse(requests, "Access requests fetched successfully"));
    },

    /** Withdraw a request still waiting. */
    cancelAccessRequest: async (req: Request, res: Response) => {
        const emp_info = employeeOf(res);
        if (!emp_info) { unauthorizedResponse("permission denied! Please login to access", res); return; }
        const request_id = Number(req.body.request_id);
        if (!request_id) { serviceNotAcceptable("Request id is required", res); return; }
        const request = await getRequest(request_id);
        //their own, and still open
        if (!request || request.emp_id !== emp_info.id) { serviceNotAcceptable("Request not found", res); return; }
        if (request.status !== 'pending') { serviceNotAcceptable("This request has already been reviewed", res); return; }
        await DB.query("update employee_access_request set status='cancelled' where id=?", [request_id]);
        res.json(successResponse({}, "Request cancelled"));
    },

    /** Manager: everything waiting in the branch they are currently working in. */
    pendingAccessRequests: async (_req: Request, res: Response) => {
        const emp_info = await requireBranchManager(res);
        if (!emp_info) return;
        const requests = await listPendingRequests(emp_info.branch_id);
        res.json(successResponse({ requests, max_hours: MAX_GRANT_HOURS }, "Pending requests fetched successfully"));
    },

    /**
     * Manager: approve or reject. The window runs from now for the hours granted, which may be
     * fewer than the hours asked for.
     */
    reviewAccessRequest: async (req: Request, res: Response) => {
        const { error } = requestParams.reviewRequest.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const emp_info = await requireBranchManager(res);
        if (!emp_info) return;
        const request = await getRequest(Number(req.body.request_id));
        if (!request) { serviceNotAcceptable("Request not found", res); return; }
        //a manager reviews their own branch's requests only
        if (request.branch_id !== emp_info.branch_id) {
            unauthorizedResponse("This request is not for your branch", res);
            return;
        }
        if (request.status !== 'pending') { serviceNotAcceptable("This request has already been reviewed", res); return; }
        const hours = Number(req.body.hours || request.requested_hours);
        const window = await reviewRequest({
            id: request.id,
            approve: !!req.body.approve,
            reviewed_by: emp_info.id,
            hours,
            note: req.body.note || '',
        });
        res.json(successResponse(window, req.body.approve ? `Access granted for ${hours} hour(s)` : "Request rejected"));
    },

    /**
     * Manager: the devices an employee has signed in from.
     *
     * Devices belong to the employee and count in every branch they work in, so this list is not
     * filtered by branch. The caller must manage at least one branch the employee is assigned to -
     * that is what makes them one of this person's managers rather than a stranger.
     */
    employeeDevices: async (req: Request, res: Response) => {
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return;
        }
        const emp_code = <string>req.query.emp_code;
        if (!emp_code) { serviceNotAcceptable("Employee code is required", res); return; }
        const employee = await DB.get_row<{ id: number }>("select id from employee where emp_code=?", [emp_code]);
        if (!employee) { serviceNotAcceptable("Employee not found", res); return; }
        const allowed = await managesOneOfTheirBranches(emp_info, employee.id);
        if (!allowed) { unauthorizedResponse("Only a branch manager of this employee can do this", res); return; }
        const devices = await listDevices(employee.id);
        res.json(successResponse(devices, "Devices fetched successfully"));
    },

    /**
     * Manager: approve a device.
     *
     * The approval reaches every branch the employee works in, because the device is theirs and
     * they carry one device between branches. The row records who approved it and from which
     * branch, since that approval extends past the approver's own branch and should read that way.
     */
    approveEmployeeDevice: async (req: Request, res: Response) => {
        const { error } = requestParams.deviceAction.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return;
        }
        const employee = await DB.get_row<{ id: number }>("select id from employee where emp_code=?", [req.body.emp_code]);
        if (!employee) { serviceNotAcceptable("Employee not found", res); return; }
        const allowed = await managesOneOfTheirBranches(emp_info, employee.id);
        if (!allowed) { unauthorizedResponse("Only a branch manager of this employee can do this", res); return; }
        const device = await getDevice(employee.id, req.body.device_id);
        if (!device) { serviceNotAcceptable("Device not found", res); return; }
        await approveDevice(employee.id, req.body.device_id, emp_info.id, emp_info.branch_id);
        res.json(successResponse({}, "Device approved for all of this employee's branches"));
    },

    /** Manager: block a device. Takes effect on its next request. */
    blockEmployeeDevice: async (req: Request, res: Response) => {
        const { error } = requestParams.deviceAction.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return;
        }
        const employee = await DB.get_row<{ id: number }>("select id from employee where emp_code=?", [req.body.emp_code]);
        if (!employee) { serviceNotAcceptable("Employee not found", res); return; }
        const allowed = await managesOneOfTheirBranches(emp_info, employee.id);
        if (!allowed) { unauthorizedResponse("Only a branch manager of this employee can do this", res); return; }
        await blockDevice(employee.id, req.body.device_id);
        res.json(successResponse({}, "Device blocked"));
    },

    /**
     * Manager: set which devices this employee may use in one branch.
     *
     * Per branch, not per employee: the same person can be a field rep in one branch and office
     * staff in another. Defaults to the branch of the active session, and the manager may only set
     * it for a branch they manage.
     */
    setAllowedDevice: async (req: Request, res: Response) => {
        const { error } = requestParams.setAllowedDevice.validate(req.body);
        if (error) { serviceNotAcceptable(error.details[0].message, res); return; }
        const { emp_info, tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return;
        }
        const branch_id = req.body.branch_id ? Number(req.body.branch_id) : emp_info.branch_id;
        const isManager = await isBranchManagerOf(emp_info.id, branch_id);
        if (!isManager) { unauthorizedResponse("Only the manager of that branch can set this", res); return; }
        const employee = await DB.get_row<{ id: number }>("select id from employee where emp_code=?", [req.body.emp_code]);
        if (!employee) { serviceNotAcceptable("Employee not found", res); return; }
        const assignment = await getAssignment(employee.id, branch_id);
        if (!assignment) { serviceNotAcceptable("Employee is not assigned to this branch", res); return; }
        await DB.query(
            "update employee_branch set allowed_device=? where emp_id=? and branch_id=?",
            [req.body.allowed_device, employee.id, branch_id]
        );
        res.json(successResponse({ branch_id, allowed_device: req.body.allowed_device }, "Device restriction updated"));
    },
};

/**
 * Does the caller manage any branch this employee is assigned to?
 *
 * The test for anything about a device, since a device is not a per-branch thing: all of this
 * employee's managers supervise the same person and the same phone, so any of them may vouch for
 * it. Deliberately wider than "manages the branch I am switched to" - and wider than the rest of
 * the system - which is why every device action records who did it and from where.
 */
const managesOneOfTheirBranches = async (emp_info: ILoggedinEmpInfo, target_emp_id: number): Promise<boolean> => {
    const theirBranches = await listAssignments(target_emp_id);
    for (const branch of theirBranches) {
        if (await isBranchManagerOf(emp_info.id, branch.branch_id)) return true;
    }
    return false;
}

export default employeeDeviceController;
