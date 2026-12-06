import { Request, Response } from "express";
import Joi from "joi";
import {
    internalServerError, parameterMissingResponse, serviceNotAcceptable, successResponse, unauthorizedResponse
} from "../services/response";
import { findDltIdOwner } from "./sms-template";
import { sendJioSms } from "../services/jio-sms";

/**
 * Pre-approved SMS templates (table sms_template_library). Careipro registers these generic templates
 * on DLT once, and any clinic can add one to its own templates without applying for approval.
 * Adding copies the template into clinic_sms_template as APPROVED with library_template_id set, so
 * sending (phase 2) only ever reads clinic_sms_template. Saving a library template pushes the change
 * to every clinic copy, so a corrected DLT id or text reaches every clinic.
 * The library is shared by all clinics, it is not scoped to the staff's branch.
 */

const DLT_VARIABLE = '{#var#}';
//one send is kept small enough to finish inside a single request
const MAX_NUMBERS_PER_SEND = 100;
//DLT lets each {#var#} hold at most 30 characters
const MAX_VARIABLE_LENGTH = 30;
const SEND_CONCURRENCY = 5;

const reqSchema = {
    save: Joi.object({
        //0 or missing adds a new library template
        id: Joi.number().integer().min(0).default(0),
        template_name: Joi.string().trim().min(3).max(100).required(),
        template_type: Joi.string().valid('SERVICE_IMPLICIT', 'SERVICE_EXPLICIT', 'PROMOTIONAL').required(),
        category: Joi.string().trim().max(50).allow('').default(''),
        template_content: Joi.string().trim().min(10).max(1000).required(),
        dlt_template_id: Joi.string().trim().pattern(/^[0-9]{10,25}$/).required()
            .messages({ 'string.pattern.base': 'DLT template id must be the numeric id shown on Jio TrueConnect' }),
        sender_id: Joi.string().trim().min(1).max(10).required(),
        //false keeps it for internal use (e.g. the rebook-link template), true lets clinics self-add it
        is_clinic_visible: Joi.boolean().default(false),
    }),
    setActive: Joi.object({
        id: Joi.number().integer().required(),
        is_active: Joi.boolean().required(),
    }),
    setClinicVisible: Joi.object({
        id: Joi.number().integer().required(),
        is_clinic_visible: Joi.boolean().required(),
    }),
    send: Joi.object({
        library_template_id: Joi.number().integer().required(),
        variables: Joi.array().items(Joi.string().trim().max(MAX_VARIABLE_LENGTH).allow('')).default([]),
        mobile_numbers: Joi.string().trim().min(1).required(),
    }),
}

//same rule the clinic dashboard applies to templates clinics write themselves
const contentProblem = (content: string): string => {
    const withoutVariables = content.split(DLT_VARIABLE).join('');
    if (/\{#|#\}/.test(withoutVariables)) {
        return `Variables must be written exactly as ${DLT_VARIABLE}`;
    }
    if (!withoutVariables.trim()) {
        return "The message needs some fixed text, it can not be only variables";
    }
    return '';
}

//same reading of the pasted numbers the clinic-side send page uses (clinic-dashboard-api model/sms-template)
const parseMobileNumbers = (text: string) => {
    const valid: string[] = [];
    const invalid: string[] = [];
    let duplicates = 0;
    const seen = new Set<string>();
    const toMobile = (entry: string) => {
        let digits = entry.replace(/[^0-9]/g, '');
        if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
        if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
        return /^[6-9][0-9]{9}$/.test(digits) ? digits : '';
    };
    const add = (mobile: string) => {
        if (seen.has(mobile)) {
            duplicates++;
            return;
        }
        seen.add(mobile);
        valid.push(mobile);
    };
    text.split(/[\n\r,;]+/).map(entry => entry.trim()).filter(Boolean).forEach(entry => {
        const whole = toMobile(entry);
        if (whole) {
            add(whole);
            return;
        }
        entry.split(/\s+/).filter(Boolean).forEach(part => {
            const mobile = toMobile(part);
            if (mobile) add(mobile);
            else invalid.push(part);
        });
    });
    return { valid, invalid, duplicates };
}

//an SMS is 160 characters, or 70 with any character outside plain English; longer ones go in parts
//of 153 / 67 and each part is charged as one SMS
const countSmsParts = (message: string) => {
    const unicode = /[^\x00-\x7F]/.test(message);
    const single = unicode ? 70 : 160;
    const multi = unicode ? 67 : 153;
    return message.length <= single ? 1 : Math.ceil(message.length / multi);
}

const smsTemplateLibraryController = {
    list: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("you are not authorised for this service", res);
        }
        try {
            const rows = await DB.get_rows(
                `select l.id,l.template_name,l.template_type,l.category,l.template_content,l.dlt_template_id,l.sender_id,
                l.is_active,l.is_clinic_visible,l.created_at,l.updated_at,ce.first_name as created_by,ue.first_name as updated_by,
                (select count(*) from clinic_sms_template t where t.library_template_id=l.id) as clinics_using
                from sms_template_library l
                left join employee ce on ce.id=l.created_by_emp_id
                left join employee ue on ue.id=l.updated_by_emp_id
                order by l.is_active desc, l.category, l.template_name`,
                []
            );
            res.json(successResponse(rows));
        } catch (err) {
            internalServerError("Something went wrong", res);
        }
    },
    save: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("you are not authorised for this service", res);
        }
        const { error, value } = reqSchema.save.validate(req.body);
        if (error) {
            return parameterMissingResponse(error.details[0].message, res);
        }
        const problem = contentProblem(value.template_content);
        if (problem) {
            return parameterMissingResponse(problem, res);
        }
        try {
            const owner = await findDltIdOwner(value.dlt_template_id, { libraryId: value.id });
            if (owner) {
                return serviceNotAcceptable(`This DLT template id is already used by ${owner}`, res);
            }
            const sender_id = value.sender_id.toUpperCase();
            if (!value.id) {
                const result: any = await DB.query(
                    "insert into sms_template_library set template_name=?,template_type=?,category=?,template_content=?,dlt_template_id=?,sender_id=?,is_clinic_visible=?,created_by_emp_id=?",
                    [value.template_name, value.template_type, value.category, value.template_content, value.dlt_template_id, sender_id, value.is_clinic_visible ? 1 : 0, tokenInfo.eid]
                );
                if (!result) {
                    return internalServerError("Could not add the template", res);
                }
                return res.json(successResponse({ id: result.insertId }, value.is_clinic_visible ? "Pre-approved template added, clinics can use it now" : "Pre-approved template added for internal use"));
            }
            const result: any = await DB.query(
                "update sms_template_library set template_name=?,template_type=?,category=?,template_content=?,dlt_template_id=?,sender_id=?,is_clinic_visible=?,updated_by_emp_id=? where id=?",
                [value.template_name, value.template_type, value.category, value.template_content, value.dlt_template_id, sender_id, value.is_clinic_visible ? 1 : 0, tokenInfo.eid, value.id]
            );
            if (!result) {
                return internalServerError("Could not save the template", res);
            }
            if (result.affectedRows < 1) {
                return serviceNotAcceptable("Pre-approved template not found", res);
            }
            //the clinics that added it send with their copy, so the copy must follow the registered template
            const copies: any = await DB.query(
                "update clinic_sms_template set template_name=?,template_type=?,category=?,template_content=?,dlt_template_id=?,sender_id=? where library_template_id=?",
                [value.template_name, value.template_type, value.category, value.template_content, value.dlt_template_id, sender_id, value.id]
            );
            const updatedClinics = copies?.affectedRows || 0;
            res.json(successResponse(
                { clinics_updated: updatedClinics },
                updatedClinics ? `Template saved and updated for ${updatedClinics} clinic(s) using it` : "Template saved"
            ));
        } catch (err) {
            internalServerError("Something went wrong", res);
        }
    },
    //an inactive template can not be added any more, clinics that already added it keep it
    setActive: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("you are not authorised for this service", res);
        }
        const { error, value } = reqSchema.setActive.validate(req.body);
        if (error) {
            return parameterMissingResponse(error.details[0].message, res);
        }
        try {
            const result: any = await DB.query(
                "update sms_template_library set is_active=?,updated_by_emp_id=? where id=?",
                [value.is_active ? 1 : 0, tokenInfo.eid, value.id]
            );
            if (!result) {
                return internalServerError("Could not update the template", res);
            }
            if (result.affectedRows < 1) {
                return serviceNotAcceptable("Pre-approved template not found", res);
            }
            res.json(successResponse(null, value.is_active ? "Template is available to clinics again" : "Template hidden from clinics"));
        } catch (err) {
            internalServerError("Something went wrong", res);
        }
    },
    //internal templates (e.g. the rebook-link template) stay active for Careipro's own use but are
    //never offered to clinics to self-add; clinics that already have a copy keep it either way
    setClinicVisible: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("you are not authorised for this service", res);
        }
        const { error, value } = reqSchema.setClinicVisible.validate(req.body);
        if (error) {
            return parameterMissingResponse(error.details[0].message, res);
        }
        try {
            const result: any = await DB.query(
                "update sms_template_library set is_clinic_visible=?,updated_by_emp_id=? where id=?",
                [value.is_clinic_visible ? 1 : 0, tokenInfo.eid, value.id]
            );
            if (!result) {
                return internalServerError("Could not update the template", res);
            }
            if (result.affectedRows < 1) {
                return serviceNotAcceptable("Pre-approved template not found", res);
            }
            res.json(successResponse(null, value.is_clinic_visible ? "Clinics can now add this template themselves" : "Marked internal use only, clinics can not self-add it"));
        } catch (err) {
            internalServerError("Something went wrong", res);
        }
    },
    /**
     * Sends an internal-only pre-approved template (is_clinic_visible=0) to a list of numbers, for
     * staff use cases like the rebook link that are not tied to any one clinic. Not routed through any
     * clinic_sms_credit balance, logged in sms_message with source='system' same as sendRebookSms.
     */
    send: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("you are not authorised for this service", res);
        }
        const { error, value } = reqSchema.send.validate(req.body);
        if (error) {
            return parameterMissingResponse(error.details[0].message, res);
        }
        try {
            const template: any = await DB.get_row(
                "select id,template_name,template_type,template_content,dlt_template_id,sender_id from sms_template_library where id=? and is_active=1 and is_clinic_visible=0",
                [value.library_template_id]
            );
            if (!template) {
                return serviceNotAcceptable("This template is not available for internal sending", res);
            }
            const pieces: string[] = template.template_content.split(DLT_VARIABLE);
            const variableCount = pieces.length - 1;
            const variables: string[] = (value.variables || []).map((v: string) => String(v ?? '').trim());
            if (variables.length !== variableCount) {
                return serviceNotAcceptable(`This template needs ${variableCount} value(s), ${variables.length} given`, res);
            }
            const emptyIndex = variables.findIndex(v => !v);
            if (emptyIndex >= 0) {
                return serviceNotAcceptable(`Please fill value ${emptyIndex + 1} of the message`, res);
            }

            const { valid, invalid, duplicates } = parseMobileNumbers(value.mobile_numbers);
            if (valid.length === 0) {
                return serviceNotAcceptable("Please enter at least one valid 10 digit mobile number", res);
            }
            if (valid.length > MAX_NUMBERS_PER_SEND) {
                return serviceNotAcceptable(`You can send to at most ${MAX_NUMBERS_PER_SEND} numbers at a time, ${valid.length} given`, res);
            }

            //only the platform-wide block list applies here, there is no single clinic to scope it to
            const blockedRows = await DB.get_rows<{ mobile_no: string }>("select mobile_no from blocked_mobile_numbers where clinic_id=0", []);
            const blockedSet = new Set(blockedRows.map(row => row.mobile_no));
            const blocked = valid.filter(mobile => blockedSet.has(mobile));
            const recipients = valid.filter(mobile => !blockedSet.has(mobile));

            const message = pieces.reduce((text, piece, index) => text + piece + (index < variableCount ? variables[index] : ''), '');
            const parts = countSmsParts(message);
            const sms_type = template.template_type === 'PROMOTIONAL' ? 'P' : 'T';

            const sent: string[] = [];
            const failed: { mobile: string, reason: string }[] = [];
            for (let start = 0; start < recipients.length; start += SEND_CONCURRENCY) {
                const batch = recipients.slice(start, start + SEND_CONCURRENCY);
                const results = await Promise.all(batch.map(mobile => sendJioSms({
                    mobile,
                    message,
                    sms_type,
                    dlt_template_id: template.dlt_template_id,
                    sender_id: template.sender_id,
                    source: 'system',
                    source_user_id: tokenInfo.eid || 0,
                    tag: 'internal_library_sms',
                })));
                results.forEach((result, index) => {
                    if (result.success) sent.push(batch[index]);
                    else failed.push({ mobile: batch[index], reason: result.error || 'Failed' });
                });
            }

            const summary = { sent: sent.length, failed, blocked, invalid, duplicates, sms_parts: parts };
            if (sent.length === 0) {
                const failure = serviceNotAcceptable(blocked.length && !recipients.length ? "All the numbers are blocked" : "No SMS could be sent, please try again");
                return res.status(failure.code).json({ ...failure, data: summary });
            }
            res.json(successResponse(summary, `SMS sent to ${sent.length} number${sent.length === 1 ? '' : 's'}`));
        } catch (err) {
            internalServerError("Something went wrong", res);
        }
    },
}

export default smsTemplateLibraryController;
