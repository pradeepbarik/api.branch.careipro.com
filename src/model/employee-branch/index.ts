/**
 * Branch assignments of an employee.
 *
 * An employee may work in several branches. employee.branch_id remains the primary/home branch,
 * and every branch they may work in - the primary included - has a row in employee_branch. A
 * lookup therefore never needs to special-case the primary.
 *
 * is_branch_manager lives on the assignment, not on the employee, so one person can manage
 * several branches. A branch still has at most one manager; setBranchManager enforces that.
 */
import { get_current_datetime } from '../../services/datetime';

export type TAssignedBranch = {
    branch_id: number;
    branch_name: string;
    branch_dist: string;
    branch_state: string;
    branch_location: string;
    is_primary: number;
    is_branch_manager: number;
    /** which devices they may work from in this branch; 'any' unless a manager restricted them */
    allowed_device: 'any' | 'mobile' | 'desktop';
};

const BRANCH_FIELDS = `employee_branch.branch_id,
    branch.name as branch_name,
    branch.district as branch_dist,
    branch.state as branch_state,
    branch.location as branch_location,
    employee_branch.is_primary,
    employee_branch.is_branch_manager,
    employee_branch.allowed_device`;

/**
 * The one assignment row, or null when the employee may not work in that branch. Used by login,
 * by the switch-branch endpoint and by the request middleware, so it is the single gate that
 * decides whether a token is valid for a branch.
 */
export const getAssignment = (emp_id: number, branch_id: number): Promise<TAssignedBranch | null> => {
    return DB.get_row<TAssignedBranch>(
        `select ${BRANCH_FIELDS}
         from employee_branch join branch on employee_branch.branch_id=branch.id
         where employee_branch.emp_id=? and employee_branch.branch_id=? and employee_branch.status='active'`,
        [emp_id, branch_id]
    );
}

/** Every branch the employee may work in, primary first, for the header switcher. */
export const listAssignments = (emp_id: number): Promise<TAssignedBranch[]> => {
    return DB.get_rows<TAssignedBranch>(
        `select ${BRANCH_FIELDS}
         from employee_branch join branch on employee_branch.branch_id=branch.id
         where employee_branch.emp_id=? and employee_branch.status='active'
         order by employee_branch.is_primary desc, branch.name`,
        [emp_id]
    );
}

/**
 * Is this employee the manager of this one branch? Read on every attendance admin request rather
 * than taken from the token, so a change of manager takes effect without a fresh login.
 */
export const isBranchManagerOf = async (emp_id: number, branch_id: number): Promise<boolean> => {
    const row = await DB.get_row<{ is_branch_manager: number }>(
        `select is_branch_manager from employee_branch
         where emp_id=? and branch_id=? and status='active'`,
        [emp_id, branch_id]
    );
    return row?.is_branch_manager === 1;
}

/** Add a branch to an employee. Re-assigning a branch they already hold is a no-op. */
export const addAssignment = async (params: {
    emp_id: number,
    branch_id: number,
    is_primary?: boolean,
    assigned_by: number,
}): Promise<void> => {
    await DB.query(
        `insert into employee_branch set emp_id=?, branch_id=?, is_primary=?, status='active', assigned_on=?, assigned_by=?
         on duplicate key update status='active'`,
        [params.emp_id, params.branch_id, params.is_primary ? 1 : 0, get_current_datetime(), params.assigned_by]
    );
}

/**
 * Take a branch away. The caller must have checked that this is neither the primary nor the
 * employee's last branch - an employee with no branch cannot log in anywhere.
 */
export const removeAssignment = async (emp_id: number, branch_id: number): Promise<void> => {
    await DB.query("delete from employee_branch where emp_id=? and branch_id=? and is_primary=0", [emp_id, branch_id]);
}

/**
 * Make this employee the manager of this branch. The branch's previous manager is demoted, so a
 * branch keeps exactly one manager, while this employee keeps the branches they already manage.
 */
export const setBranchManager = async (emp_id: number, branch_id: number): Promise<void> => {
    await DB.query("update employee_branch set is_branch_manager=0 where branch_id=? and is_branch_manager=1", [branch_id]);
    await DB.query("update employee_branch set is_branch_manager=1 where emp_id=? and branch_id=?", [emp_id, branch_id]);
}

export default { getAssignment, listAssignments, isBranchManagerOf, addAssignment, removeAssignment, setBranchManager };
