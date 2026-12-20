import { Request, Response } from 'express';
import Joi, { ValidationResult } from 'joi';
import { parameterMissingResponse, internalServerError } from '../../services/response';
import { login } from '../../model/authentication';
const requestParams = {
    login: Joi.object({
        username: Joi.string().required().min(5).max(15),
        password: Joi.string().required().min(5).max(15),
        branch_id: Joi.number().required(),
        //What the browser says about itself, so the device can be recognised and shown to a manager.
        //device_id is one the server issued on an earlier sign-in and the client kept; anything else
        //here is a claim by the client and is treated as a label, never as permission.
        device: Joi.object({
            device_id: Joi.string().guid().allow('').optional(),
            device_label: Joi.string().max(100).allow('').optional(),
            device_type: Joi.string().max(20).allow('').optional(),
            os: Joi.string().max(60).allow('').optional(),
            browser: Joi.string().max(60).allow('').optional(),
            user_agent: Joi.string().max(400).allow('').optional(),
        }).optional()
    })
}
const authenticationController = {
    login: async (req: Request, res: Response) => {
        const { body, ip } = req;
        const validation: ValidationResult = requestParams.login.validate(body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        let clientIp = res.locals.clientIp ? res.locals.clientIp : ip;
        let result = await login({ user_name: body.username, password: body.password, branch_id: body.branch_id, IP: clientIp || "", device: body.device });
        res.status(result.code).json(result);
    }
}
export default authenticationController;