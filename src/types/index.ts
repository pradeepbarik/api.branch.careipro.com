import {Request} from 'express';
import {Files} from 'formidable';
export interface FormdataRequest extends Request{
    files?:any;
}
export interface ILoggedinEmpInfo{
    id:number,
    first_name:string,
    emp_code:string,
    branch_id:number,
    department_id:number,
    /** the device this request came from, as bound into the x-api-key at login */
    device_id?:string,
    /** which devices this employee may work from in this branch */
    allowed_device?:'any'|'mobile'|'desktop'
}
export interface ITokenInfo{
    log_ip: string,
    eid: number,
    ec: string,
    es: string,
    bid: number,
    did: number,
    dc: string,
    mob: number,
    bs: string,
    bd: string,
    gt: string,
    /**
     * device_id the key was minted for. Bound at login and carried over unchanged by switch-branch,
     * since a device belongs to the employee and not to one branch. Optional: keys minted before
     * this existed have no dv, and are treated as an unknown device.
     */
    dv?: string
}