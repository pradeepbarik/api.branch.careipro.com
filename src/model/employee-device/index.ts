/**
 * Devices an employee may work from, and the temporary grants that widen that.
 *
 * A device belongs to the employee, not to a branch: one person, one phone, used in every branch
 * they work in. So a device is registered and approved once and counts everywhere. The device_id
 * is a uuid the server issues the first time it sees a device - an identifier, not a secret - and
 * the x-api-key is bound to it, so a key copied to another machine stops working.
 *
 * Whether the employee may use a phone, a desktop, or either is a separate question and belongs to
 * the branch (employee_branch.allowed_device), because the same person can be a field rep in one
 * branch and office staff in another.
 *
 * A word on how much this is worth: device TYPE is read from the User-Agent, which the client
 * chooses, so it stops someone casually opening the site on an office desktop and nothing more.
 * The part with real teeth is the device binding - access depends on a row the server wrote and a
 * manager approved. Treat the type rule as convenience over that, not as a security boundary.
 */
import crypto from 'crypto';
import { get_current_datetime, moment, formatDateTime } from '../../services/datetime';

export type TDeviceStatus = 'pending' | 'approved' | 'blocked';
export type TAllowedDevice = 'any' | 'mobile' | 'desktop';

export type TEmployeeDevice = {
    id: number;
    emp_id: number;
    device_id: string;
    device_label: string;
    device_type: string;
    os: string;
    browser: string;
    user_agent: string;
    last_ip: string;
    status: TDeviceStatus;
    first_seen: string;
    last_seen: string;
    approved_by: number;
    approved_from_branch: number;
    approved_on: string | null;
};

export type TDeviceInfoInput = {
    device_id?: string;
    device_label?: string;
    device_type?: string;
    os?: string;
    browser?: string;
    user_agent?: string;
};

export const getDevice = (emp_id: number, device_id: string): Promise<TEmployeeDevice | null> => {
    return DB.get_row<TEmployeeDevice>("select * from employee_device where emp_id=? and device_id=?", [emp_id, device_id]);
}

export const listDevices = (emp_id: number): Promise<TEmployeeDevice[]> => {
    return DB.get_rows<TEmployeeDevice>("select * from employee_device where emp_id=? order by last_seen desc", [emp_id]);
}

/**
 * Record the device this request came from, returning its device_id.
 *
 * A device the employee has used before is only touched - last_seen and last_ip - so an approval
 * is never undone by signing in again. An unknown one is created as 'pending': it is recorded and
 * visible to the manager, but counts as unapproved until someone says otherwise.
 *
 * The caller's claimed device_id is trusted only as far as "have I seen this before for THIS
 * employee": the uniqueness key is (emp_id, device_id), so one employee's device_id is meaningless
 * on another's account.
 */
export const registerOrTouchDevice = async (emp_id: number, info: TDeviceInfoInput, ip: string): Promise<TEmployeeDevice> => {
    const now = get_current_datetime();
    if (info.device_id) {
        const existing = await getDevice(emp_id, info.device_id);
        if (existing) {
            await DB.query(
                "update employee_device set last_seen=?, last_ip=?, user_agent=?, device_type=?, os=?, browser=? where emp_id=? and device_id=?",
                [now, ip, info.user_agent || existing.user_agent, info.device_type || existing.device_type, info.os || existing.os, info.browser || existing.browser, emp_id, info.device_id]
            );
            return { ...existing, last_seen: now, last_ip: ip };
        }
    }
    //server-issued, so the employee cannot pick a device_id that collides with one of their own
    const device_id = crypto.randomUUID();
    const label = info.device_label || [info.os, info.browser].filter(Boolean).join(' · ') || 'Unknown device';
    await DB.query(
        "insert into employee_device set emp_id=?, device_id=?, device_label=?, device_type=?, os=?, browser=?, user_agent=?, last_ip=?, status='pending', first_seen=?, last_seen=?",
        [emp_id, device_id, label, info.device_type || '', info.os || '', info.browser || '', (info.user_agent || '').slice(0, 400), ip, now, now]
    );
    const created = await getDevice(emp_id, device_id);
    //the row was just written; the fallback only keeps the type honest
    return created || {
        id: 0, emp_id, device_id, device_label: label, device_type: info.device_type || '', os: info.os || '',
        browser: info.browser || '', user_agent: info.user_agent || '', last_ip: ip, status: 'pending',
        first_seen: now, last_seen: now, approved_by: 0, approved_from_branch: 0, approved_on: null,
    };
}

/**
 * Approve a device for an employee, everywhere.
 *
 * Any manager of any branch the employee is assigned to may do this - the device is the employee's,
 * and all of those managers supervise the same person - so the row records who approved it and
 * from which branch, since the approval reaches branches other than the approver's own.
 */
export const approveDevice = async (emp_id: number, device_id: string, approved_by: number, from_branch: number): Promise<void> => {
    await DB.query(
        "update employee_device set status='approved', approved_by=?, approved_from_branch=?, approved_on=? where emp_id=? and device_id=?",
        [approved_by, from_branch, get_current_datetime(), emp_id, device_id]
    );
}

/** Block a device. Takes effect on its next request, since the gate re-reads this every time. */
export const blockDevice = async (emp_id: number, device_id: string): Promise<void> => {
    await DB.query("update employee_device set status='blocked' where emp_id=? and device_id=?", [emp_id, device_id]);
}

export type TAccessRequest = {
    id: number;
    emp_id: number;
    branch_id: number;
    device_id: string;
    reason: string;
    requested_hours: number;
    requested_on: string;
    status: 'pending' | 'approved' | 'rejected' | 'cancelled';
    reviewed_by: number;
    reviewed_on: string | null;
    review_note: string;
    valid_from: string | null;
    valid_until: string | null;
};

/**
 * A live grant for this employee, device and branch, or null.
 *
 * Scoped to one branch on purpose: a manager widens access inside their own branch only. The window
 * is compared against the clock on every request, so an expired grant stops working immediately
 * rather than at the next login.
 */
export const getActiveGrant = (emp_id: number, device_id: string, branch_id: number): Promise<TAccessRequest | null> => {
    return DB.get_row<TAccessRequest>(
        `select * from employee_access_request
         where emp_id=? and device_id=? and branch_id=? and status='approved'
           and valid_from <= ? and valid_until > ?
         order by valid_until desc`,
        [emp_id, device_id, branch_id, get_current_datetime(), get_current_datetime()]
    );
}

/** The employee's own requests, newest first, for the screen that shows where a request got to. */
export const listMyRequests = (emp_id: number, branch_id: number): Promise<TAccessRequest[]> => {
    return DB.get_rows<TAccessRequest>(
        "select * from employee_access_request where emp_id=? and branch_id=? order by requested_on desc limit 20",
        [emp_id, branch_id]
    );
}

/** Anything still waiting on this branch's manager. */
export const listPendingRequests = (branch_id: number): Promise<any[]> => {
    return DB.get_rows<any>(
        `select r.*, concat(e.first_name,' ',e.last_name) as employee_name, e.emp_code, e.designation,
                d.device_label, d.device_type, d.os, d.browser, d.user_agent, d.last_ip,
                d.status as device_status, d.first_seen as device_first_seen
         from employee_access_request r
         join employee e on e.id=r.emp_id
         left join employee_device d on d.emp_id=r.emp_id and d.device_id=r.device_id
         where r.branch_id=? and r.status='pending'
         order by r.requested_on`,
        [branch_id]
    );
}

export const getRequest = (id: number): Promise<TAccessRequest | null> => {
    return DB.get_row<TAccessRequest>("select * from employee_access_request where id=?", [id]);
}

/** A request still waiting, so one employee cannot pile up a queue for one device and branch. */
export const getPendingRequest = (emp_id: number, device_id: string, branch_id: number): Promise<TAccessRequest | null> => {
    return DB.get_row<TAccessRequest>(
        "select * from employee_access_request where emp_id=? and device_id=? and branch_id=? and status='pending'",
        [emp_id, device_id, branch_id]
    );
}

export const createRequest = async (params: {
    emp_id: number, branch_id: number, device_id: string, reason: string, requested_hours: number,
}): Promise<void> => {
    await DB.query(
        "insert into employee_access_request set emp_id=?, branch_id=?, device_id=?, reason=?, requested_hours=?, requested_on=?, status='pending'",
        [params.emp_id, params.branch_id, params.device_id, params.reason.slice(0, 300), params.requested_hours, get_current_datetime()]
    );
}

/**
 * Approve or reject. The window opens now and runs for the hours granted - which need not be the
 * hours asked for, so a manager can give two of the eight requested.
 */
export const reviewRequest = async (params: {
    id: number, approve: boolean, reviewed_by: number, hours: number, note: string,
}): Promise<{ valid_from: string, valid_until: string } | null> => {
    const now = get_current_datetime();
    if (!params.approve) {
        await DB.query(
            "update employee_access_request set status='rejected', reviewed_by=?, reviewed_on=?, review_note=? where id=?",
            [params.reviewed_by, now, params.note.slice(0, 300), params.id]
        );
        return null;
    }
    const valid_until = formatDateTime(moment().utcOffset("+05:30").add(params.hours, 'hours'));
    await DB.query(
        "update employee_access_request set status='approved', reviewed_by=?, reviewed_on=?, review_note=?, valid_from=?, valid_until=? where id=?",
        [params.reviewed_by, now, params.note.slice(0, 300), now, valid_until, params.id]
    );
    return { valid_from: now, valid_until };
}

export type TDeviceBlock = {
    message: string,
    reason: 'device_type' | 'device_blocked' | 'device_unknown',
    allowed_device: string,
    device_id: string,
    /** true when a request is already with the manager, so the UI says "waiting" not "ask" */
    request_pending: boolean,
};

/**
 * Decide whether this employee may work from this device, in this branch, right now.
 *
 * Returns null to allow. Lives here rather than in the middleware so that the gate and the screen
 * that explains the gate cannot drift apart: the middleware calls this to block a request, and
 * my-device-access calls the same function to tell the employee why - one implementation, one
 * answer.
 *
 * The order matters:
 *
 *  1. allowed_device 'any' - the default, and what every existing assignment reads - allows
 *     everything, so none of this is reachable until a manager deliberately restricts someone.
 *  2. A device the manager blocked is refused outright, and no temporary grant overrides it.
 *     Blocking is the strong statement; an access request should not undo it.
 *  3. The right kind of device, approved by a manager, passes.
 *  4. Otherwise a live grant for this employee, device AND branch lets them through. Checked last,
 *     so a grant only ever widens access and never narrows it, and compared against the clock on
 *     every request, so it stops working the moment it expires rather than at the next login.
 *
 * Device TYPE comes from the User-Agent, which the client chooses, so step 3's type test stops
 * casual use on the wrong device and nothing more. The approval test is the half with teeth: it
 * depends on a row the server wrote and a human approved.
 */
export const deviceAccessBlock = async (params: {
    emp_id: number, branch_id: number, device_id: string, allowed_device: TAllowedDevice,
}): Promise<TDeviceBlock | null> => {
    const { emp_id, branch_id, allowed_device, device_id } = params;
    if (allowed_device === 'any') {
        return null;
    }
    const pending = async () => {
        if (!device_id) return false;
        return (await getPendingRequest(emp_id, device_id, branch_id)) !== null;
    };
    //a key minted before device binding existed, or one that lost its claim: treat as unknown
    if (!device_id) {
        return {
            message: "This account is restricted to approved devices. Please sign in again so this device can be registered.",
            reason: 'device_unknown', allowed_device, device_id: '', request_pending: false,
        };
    }
    const device = await getDevice(emp_id, device_id);
    if (device?.status === 'blocked') {
        return {
            message: "This device has been blocked by your branch manager.",
            reason: 'device_blocked', allowed_device, device_id, request_pending: false,
        };
    }
    const typeMatches = device ? device.device_type === allowed_device : false;
    if (typeMatches && device?.status === 'approved') {
        return null;
    }
    if (await getActiveGrant(emp_id, device_id, branch_id)) {
        return null;
    }
    if (!typeMatches) {
        return {
            message: `This account can only be used on a ${allowed_device} device in this branch.`,
            reason: 'device_type', allowed_device, device_id, request_pending: await pending(),
        };
    }
    return {
        message: "This device is waiting for your branch manager's approval.",
        reason: 'device_unknown', allowed_device, device_id, request_pending: await pending(),
    };
}

export default {
    getDevice, listDevices, registerOrTouchDevice, approveDevice, blockDevice,
    getActiveGrant, listMyRequests, listPendingRequests, getRequest, getPendingRequest,
    createRequest, reviewRequest, deviceAccessBlock,
};
