import { Request, Response, NextFunction } from 'express';
import moment from 'moment';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import formidable, { Files } from 'formidable';
import { rateLimitErrorResponse, unauthorizedResponse, internalServerError, forbiddenResponse } from '../services/response';
import { deviceAccessBlock } from '../model/employee-device';
import { decrypt } from '../services/encryption';
import { get_current_datetime } from '../services/datetime';
import { ILoggedinEmpInfo, ITokenInfo, FormdataRequest } from '../types';
export const responseTime = (req: Request, res: Response, next: NextFunction) => {
    let clientIp = req.headers['x-real-ip'] ? <string>req.headers['x-real-ip'] : req.ip;
    res.locals.clientIp=clientIp;
    let start = Date.now();
    res.on('finish', () => {
        let duration = Date.now() - start;
        // console.log("duration",duration);
    })
    next();
}
export const requestOriginValidation = (req: Request, res: Response, next: NextFunction) => {
    // res.set('Access-Control-Allow-Origin', 'branch.careipro.com');
    next();
}
export const loginRatelimit = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 3,
    message: rateLimitErrorResponse(),
    standardHeaders: true,
    legacyHeaders: false,
})
export const apiRateLimit = (count: number, timeInterval: number) => {
    return rateLimit({
        windowMs: timeInterval * 1000, // 1 minute
        max: count,
        message: rateLimitErrorResponse(),
        standardHeaders: true,
        legacyHeaders: false,
    })
}
export const xApiKeyValidation = (req: Request, res: Response, next: NextFunction) => {
    try {
        const { ip, headers } = req;
        let token = headers['x-api-key'];
        let clientIp = res.locals.clientIp?res.locals.clientIp : ip;
        if (token) {
            let decodeddata = decrypt(typeof token === 'string' ? token : token[0]);
            if (decodeddata) {
                let tokenData: ITokenInfo = JSON.parse(decodeddata);
                if (tokenData.log_ip !== clientIp && false) {
                    unauthorizedResponse("invalid api key (ip mismatched)", res);
                    return;
                }
                res.locals.tokenInfo = tokenData;
                next();
            } else {
                unauthorizedResponse("invalid api key", res);
            }
        } else {
            unauthorizedResponse("api key is missing", res);
        }
    } catch (err) {
        internalServerError("internal server error", res);
    }
}
export const checkTokenExist = (req: Request, res: Response, next: NextFunction) => {
    const { tokenInfo } = res.locals;
    if (typeof tokenInfo !== 'undefined') {
        next();
    } else {
        unauthorizedResponse("permission denied! Please login to access", res);
    }
}
/**
 * @param level 0 = just employee or not, 1 = active or not
 * @param skipDeviceCheck let the request through even when the employee's device is not allowed in
 *   this branch. Only for the handful of routes that must keep working while blocked - the ones
 *   that raise an access request and read its state - since without them a blocked employee is shut
 *   out of the very screen that would unblock them. Everything else is gated by default.
 */
export const employeeValidation = (level: number = 0, skipDeviceCheck: boolean = false) => {
    return async (req: Request, res: Response, next: NextFunction) => {
        const { tokenInfo } = res.locals;
        try {
            if (!tokenInfo) {
                unauthorizedResponse("invalid api key", res);
                return;
            }
            //The branch in the token is checked against employee_branch rather than against
            //employee.branch_id, because an employee may be assigned to several branches and the
            //token is minted for whichever one they signed in to or switched to. The check is
            //relaxed, not dropped: it is still what stops a token being used in a branch the
            //employee holds no assignment in, and - since it is re-read on every request - what
            //revokes access the moment an assignment is removed.
            let employee: any = await DB.get_row("select employee.id,employee.first_name,employee.last_name,employee.emp_code,employee.department_id,employee.status,employee_branch.branch_id,employee_branch.allowed_device from employee join employee_branch on employee_branch.emp_id=employee.id and employee_branch.status='active' where employee.id=? and employee.emp_code=? and employee_branch.branch_id=? and employee.department_id=?", [tokenInfo.eid, tokenInfo.ec, tokenInfo.bid, tokenInfo.did]);
            if (employee) {
                const empinfo: ILoggedinEmpInfo = {
                    //the branch this request acts in, i.e. the one the token was minted for, not
                    //necessarily the employee's home branch
                    id: employee.id,
                    first_name: employee.first_name,
                    emp_code: employee.emp_code,
                    branch_id: employee.branch_id,
                    department_id: employee.department_id,
                    device_id: tokenInfo.dv,
                    allowed_device: employee.allowed_device || 'any'
                };
                if (level === 1 && employee.status !== 'active') {
                    unauthorizedResponse("Loggedin employee status is in-active", res);
                    return;
                }
                if (!skipDeviceCheck) {
                    const block = await deviceAccessBlock({
                        emp_id: empinfo.id,
                        branch_id: empinfo.branch_id,
                        device_id: empinfo.device_id || '',
                        allowed_device: empinfo.allowed_device || 'any',
                    });
                    if (block) {
                        //403 rather than 401 on purpose: the frontend logs out on 401, and they need
                        //to stay signed in to ask their manager for access
                        const { message, ...detail } = block;
                        forbiddenResponse(message, detail, res);
                        return;
                    }
                }
                res.locals.emp_info = empinfo;
                next();
            } else {
                unauthorizedResponse("invalid employee info", res);
            }
        } catch (err) {
            internalServerError("internal server error", res);
        }
    }
}
export const checkUnderBranch = (req: Request, res: Response, next: NextFunction) => {
    const { tokenInfo, emp_info } = res.locals;
    const { body }: { body: any } = req;
    if (tokenInfo && body.branch_id && tokenInfo.bid !== body.branch_id) {
        unauthorizedResponse("This is not under your branch", res);
        return
    }
    next();
}
export const shouldCompress = (req: Request, res: Response) => {
    if (req.headers['x-no-compression']) {
        // don't compress responses with this request header
        return false
    }
    // fallback to standard filter function
    return compression.filter(req, res)
}
export const handelError = (cb: (req: Request, res: Response, next: NextFunction) => void) => {
    return async (req: Request, res: Response, next: NextFunction) => {
        try {
            await cb(req, res, next);
        } catch (err: any) {
            console.log(err);
            internalServerError(`Internal server error (${err.message})`, res);
        }
    }
}
const parseForm = (req: any): Promise<{ fields: any, files: Files }> => {
    return new Promise((resolve, reject) => {
        const form = formidable({});
        form.parse(req, (err, fields, files) => {
            if (!err) {
                resolve({ fields: fields, files: files })
            } else {
                reject(err);
            }
        });
    })
}
export const parseFormData = async (req: FormdataRequest, res: Response, next: NextFunction) => {
    try {
        const { fields, files } = await parseForm(req);
        req.body = fields;
        req.files = files;
        next();
    } catch (err: any) {
        next()
    }

}