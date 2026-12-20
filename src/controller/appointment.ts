import { Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { moment, get_current_datetime } from '../services/datetime';
import { formatToDbTimeFromObj } from '../services/datetime';
import { parameterMissingResponse, serviceNotAcceptable, successResponse, unauthorizedResponse } from '../services/response';
import appointmentsModel from '../mongo-schema/coll_apoointments';
import Joi, { ValidationResult } from 'joi';
import {CipEncodeDecode} from '../services/encryption';
import { sendJioSms } from '../services/jio-sms';
const requestParams = {
    appointments: Joi.object({
        consult_date: Joi.string().allow(""),
        booking_date: Joi.string().allow(""),
        // consultations strictly after this date (YYYY-MM-DD); used by the "future consultations" tab
        consult_after: Joi.string().allow(""),
    }),
    patientHistory: Joi.object({
        patient_mobile: Joi.string().pattern(/^\+?[0-9]{6,15}$/).required(),
    }),
    appointmentsDashboard: Joi.object({
        from_date: Joi.string().required(),
        to_date: Joi.string().required(),
    }),
    rebookSmsContent: Joi.object({
        booking_id: Joi.number().required(),
    }),
    sendRebookSms: Joi.object({
        booking_id: Joi.number().required(),
        mobile: Joi.string().pattern(/^[0-9]{10}$/).required(),
    }),
}
/** DLT-registered "book appointment link" template (sms_template_library id=2) - two {#var#} slots: doctor name, then short-url code */
const REBOOK_SMS_TEMPLATE = {
    dlt_template_id: '1277179647697588095',
    sender_id: 'CIPMSG',
};
/** booking columns returned to the branch appointments page (list + patient history) */
const BOOKING_LIST_COLUMNS = "id,today_booking_id,userid,user_type,patient_id,case_id,doctor_id,clinic_id,servicelocation_id,patient_name,patient_mobile,patient_email,patient_address,patient_age,patient_gender,patient_extra_info,booked_through,booking_charge,service_charge,total_amount,booking_time,consult_date,status,payment_status,payment_method,cancelled_time,booking_cancel_reason,ask_for_feedback,city,follow_up_status,follow_up_log,pre_paid_amount,merchant,device,doctor_name,clinic_name,booked_by_user_name,booked_by_user_mobile";
const PATIENT_HISTORY_LIMIT = 100;
/**
 * Wraps a booking select (aliased t1) so only this branch's clinics are returned, with clinic contact,
 * review columns and the saved patient's code (patients.patient_code, e.g. PT000123) joined in.
 * Adds one placeholder: the branch id.
 */
const withClinicAndReview = (bookingSql: string) =>
    "select t1.*, pt.patient_code, clinics.name as clinic_name,clinics.clinic_mobno,clinics.clinic_alt_mobno,br.id as rev_id, br.rating, br.rating_date, br.review_date, br.experience, br.status as rating_status, br.review_tags, br.score from (" + bookingSql + ") as t1 join (select id,name,mobile as clinic_mobno,alt_mob_no as clinic_alt_mobno from clinics where branch_id=?) as clinics on t1.clinic_id=clinics.id left join booking_review as br on t1.id=br.booking_id left join patients as pt on t1.patient_id>0 and pt.id=t1.patient_id";
/**
 * booking.status values the dashboard counts against. Kept in one place so the
 * mapping can be corrected without touching the queries.
 */
const BOOKING_STATUS = {
    booking_request: 'waiting',
    consulted: 'confirmed',
    // not written by the booking flow yet - counts stay 0 until the status is introduced
    no_show: 'no_show',
    cancelled: ['patient_cancelled', 'doctor_cancelled'],
}
type TAppointmentTotals = {
    total_bookings: number;
    online: number;
    offline: number;
    consulted: number;
    cancelled: number;
    no_show: number;
    booking_requests_pending: number;
    pending_followups: number;
}
/** sum() returns null over an empty set, so the dashboard gets explicit zeroes instead */
const emptyAppointmentTotals = (): TAppointmentTotals => ({
    total_bookings: 0,
    online: 0,
    offline: 0,
    consulted: 0,
    cancelled: 0,
    no_show: 0,
    booking_requests_pending: 0,
    pending_followups: 0,
})
const appointmentBookingCancellReason={
    "patient_plan_changes":{reason:"Patient Plan Changes","booking_status":"patient_cancelled"},
    "patient_not_available":{reason:"Patient Not Available at given timing","booking_status":"patient_cancelled"},
    "patient_not_interested":{reason:"Patient Not Interested","booking_status":"patient_cancelled"},
    "doctor_not_available":{reason:"Doctor Not Available","booking_status":"doctor_cancelled"},
    "slot_filled_up":{reason:"Booking Limit Filled Up No Slot available","booking_status":"doctor_cancelled"},
    "service_charge_high":{reason:"Booking Service Charge is High","booking_status":"patient_cancelled"},
    "nearby_patient":{reason:"Patient location is nearby to clinic! Directly he can book appointment at clinic","booking_status":"patient_cancelled"},
    "duplicate_booking":{ reason: 'Duplicate Booking', booking_status: 'patient_cancelled' },
    "test_booking":{reason:"Test Booking","booking_status":"patient_cancelled"},
}
/** mirrors careipro.com/lib/helper/link.ts doctorDetailPageUrl - the pretty doctor-profile path staff share links from */
const buildRebookLongUrl = (row: { state: string, city: string, business_type: string | null, seo_url: string, servicelocation_id: number, doctor_id: number, booking_id: number }) => {
    const state = (row.state || '').toLowerCase().replace(" ", "-");
    const city = (row.city || '').toLowerCase().replace(" ", "-");
    const type = row.business_type && row.business_type !== 'DOCTOR' ? row.business_type.toLowerCase() : 'doctor';
    const profilePath = `/${state}/${city}/${type}/${row.seo_url}-${row.servicelocation_id}`;
    return `${profilePath}/book-appointment?action=rebook&doctor_id=${row.doctor_id}&service_loc_id=${row.servicelocation_id}&booking_id=${row.booking_id}`;
}
/**
 * Builds (or reuses) the short_urls row for a cancelled booking's rebook link and fills the DLT
 * template's two {#var#} slots with it. Scoped to the caller's own branch city so staff can't act
 * on another branch's booking. Deterministic per booking (same url -> same scode), so repeat calls
 * from "copy content" and the real send always carry identical text.
 */
const prepareRebookSms = async (booking_id: number, city: string): Promise<{ error?: string, message?: string, clinic_id?: number }> => {
    let booking: any = await DB.get_row(
        `select b.id as booking_id,b.status,b.doctor_id,b.servicelocation_id,b.clinic_id,b.city,b.doctor_name,d.seo_url,d.business_type,cl.state
         from booking b join doctor d on d.id=b.doctor_id left join clinics cl on cl.id=b.clinic_id
         where b.id=? and b.city=?`, [booking_id, city]
    );
    if (!booking) {
        return { error: "Invalid booking info" };
    }
    if (booking.status !== "patient_cancelled" && booking.status !== "doctor_cancelled") {
        return { error: "This appointment is not cancelled, so a rebook link can't be sent" };
    }
    const longUrl = buildRebookLongUrl(booking);
    let existing: any = await DB.get_row("select scode from short_urls where url=? limit 1", [longUrl]);
    let scode = existing?.scode;
    if (!scode) {
        scode = randomBytes(6).toString('base64url');
        await DB.query("insert into short_urls set scode=?,url=?,create_time=?", [scode, longUrl, get_current_datetime()]);
    }
    // booking.doctor_name is stored inconsistently (some rows already carry a "Dr." prefix), but the
    // DLT-registered template text hardcodes "Dr. {#var#}", so strip any existing prefix first.
    const bareDoctorName = booking.doctor_name.replace(/^dr\.?\s*/i, '');
    const message = `Dear Customer,\n\nClick the link to book your appointment with Dr. ${bareDoctorName}\nhttps://careipro.com/shturl?sc=${scode}\n\nThank you\nCareipro`;
    return { message, clinic_id: booking.clinic_id };
}
const appointmentController = {
    moveMysqlToMongo: async (req: Request, res: Response) => {
        let bookings = await DB.get_rows<any>("select t1.*,t2.document,t2.logs,br.rating,br.rating_date,br.visited_for,br.experience,br.ques_ans,br.review_date,br.replay,br.replay_date,br.status as rating_status,br.rating_processed,br.review_processed,br.score,br.review_tags from booking_backup as t1 left join booking_detail_backup as t2 on t1.id=t2.booking_id left join booking_review as br on t1.id=br.booking_id where t1.vertical='DOCTOR' and t1.clinic_id>0 and t1.user_type IS NOT NULL and date(t1.booking_time) between ? and ? order by booking_time", [<string>req.query.start_date, <string>req.query.end_date], true);
        for (let booking of bookings) {
            let consult_date = moment(booking.consult_date).format('YYYY-MM-DD');
            let consult_date_arr = consult_date.split("-");
            let year = consult_date_arr[0];
            let month = consult_date_arr[1];
            let day = consult_date_arr[2];
            let document = await appointmentsModel.findOne({ appointment_id: booking.id }).exec()
            if (!document) {
                console.log("=================Processing booking (" + booking.id + ")===========>")
                await new appointmentsModel({
                    appointment_id: parseInt(booking.id),
                    branch_id: 1,
                    clinic_id: parseInt(booking.clinic_id),
                    doctor_id: parseInt(booking.doctor_id),
                    service_loc_id: parseInt(booking.servicelocation_id),
                    today_booking_id: booking.today_booking_id.toString().toLowerCase(),
                    user_id: parseInt(booking.userid),
                    user_type: booking.user_type.toLowerCase(),
                    display_order: parseInt(booking.display_order),
                    patient_name: booking.patient_name.toLowerCase(),
                    patient_mobile: booking.patient_mobile.toString(),
                    patient_email: "",
                    patient_address: booking.patient_address ? booking.patient_address.toLowerCase() : "",
                    patient_age: booking.patient_age ? parseInt(booking.patient_age) : 0,
                    patient_gender: booking.patient_gender ? booking.patient_gender.toLowerCase() : "",
                    booked_through: booking.booked_through,
                    booking_charge: parseInt(booking.booking_charge),
                    doctor_fee_type: booking.doctor_fee_type ? parseInt(booking.doctor_fee_type) : "",
                    service_charge: booking.service_charge ? parseInt(booking.service_charge) : 0,
                    total_amount: parseInt(booking.total_amount),
                    booking_time: new Date(booking.booking_time),
                    consult_date: new Date(booking.consult_date),
                    consult_year: parseInt(year),
                    consult_month: parseInt(month),
                    consult_day: parseInt(day),
                    status: booking.status,
                    payment_status: booking.payment_status,
                    payment_method: booking.payment_method,
                    cancelled_time: booking.cancelled_time ? new Date(booking.cancelled_time) : "",
                    is_auto_filled: parseInt(booking.is_auto_filled),
                    ask_for_feedback: parseInt(booking.ask_for_feedback),
                    slno_group: booking.slno_group ? booking.slno_group.toLowerCase() : "",
                    vertical: booking.vertical.toLowerCase(),
                    case_id: parseInt(booking.case_id),
                    patient_paid_amount: "",
                    prescription: booking.document ? JSON.parse(booking.document) : [],
                    logs: booking.logs ? JSON.parse(booking.logs) : []
                }).save()
            } else {
                console.log("=================updating booking (" + booking.id + ")===========>")
                await appointmentsModel.findOneAndUpdate({
                    appointment_id: parseInt(booking.id)
                }, {
                    consult_date: new Date(booking.consult_date),
                    consult_year: parseInt(year),
                    consult_month: parseInt(month),
                    consult_day: parseInt(day),
                }).exec()
            }
        }
        res.json(successResponse({}, "success"))
    },
    createBookingCase: async (req: Request, res: Response) => {
        let bookings = await DB.get_rows<{ id: number, userid: number, user_type: string, doctor_id: number, servicelocation_id: number, clinic_id: number, patient_name: string, patient_mobile: string, patient_email: string, patient_address: string, patient_age: number | null, patient_gender: string, booking_time: string, consult_date: string, today_booking_id: string }>("select * from booking_backup where vertical='DOCTOR' and clinic_id>0 and user_type IS NOT NULL and date(booking_time) between ? and ? and NULLIF(case_id, '') IS NULL order by booking_time", [<string>req.query.start_date, <string>req.query.end_date]);
        for (let booking of bookings) {
            console.log("=============processing new booking=============>")
            let booking_id = booking.id;
            let userid = booking.userid;
            let user_type = booking.user_type;
            let doctor_id = booking.doctor_id;
            let servicelocation_id = booking.servicelocation_id;
            let clinic_id = booking.clinic_id;
            let patient_name = booking.patient_name;
            let patient_mobile = booking.patient_mobile;
            let now = get_current_datetime();
            let patient_date_of_birth = booking.patient_age ? formatToDbTimeFromObj(moment(<string>booking.booking_time).subtract(booking.patient_age, "years")) : null;
            let caseDetail: any = null;
            caseDetail = await DB.get_row<{ id: number, user_type: string }>("select * from booking_case where patient_mobile=? and patient_name=? and clinic_id=? and doctor_id=?", [patient_mobile, patient_name, clinic_id, doctor_id]);
            if (caseDetail) {
                console.log("===========>patient exist==================================================>")
                DB.query("update booking set case_id=? where id=? limit 1", [caseDetail.id, booking_id]);
                DB.query("update booking_case set last_booking_time=?,last_booking_consult_time=?,last_booking_id=?,last_booking_slno=?,user_id=?,user_type=?,booking_cnt=booking_cnt+1 where id=? limit 1", [booking.booking_time, booking.consult_date, booking.id, booking.today_booking_id, booking.userid, booking.user_type, caseDetail.id]);
                DB.query("insert into booking_case_users set case_id=?,user_id=?,user_type=?,last_booking_time=?,last_booking_id=?,last_booking_slno=?,last_booking_consult_time=?,doctor_id=?,clinic_id=?,service_loc_id=? ON DUPLICATE KEY UPDATE last_booking_time=?,last_booking_consult_time=?,last_booking_id=?,last_booking_slno=?,doctor_id=?,clinic_id=?,service_loc_id=?", [caseDetail.id, booking.userid, booking.user_type, booking.booking_time, booking.id, booking.today_booking_id, booking.consult_date, booking.doctor_id, booking.clinic_id, booking.servicelocation_id, booking.booking_time, booking.consult_date, booking.id, booking.today_booking_id, booking.doctor_id, booking.clinic_id, booking.servicelocation_id]);
            } else {
                console.log("===========>New patient new case======>")
                let insertres: any = await DB.query("insert into booking_case set user_id=?,user_type=?,doctor_id=?,clinic_id=?,service_loc_id=?,patient_name=?,patient_mobile=?,create_time=?,last_booking_time=?,patient_date_of_birth=?,patient_age=?,patient_gender=?,patient_address=?,last_booking_consult_time=?,last_booking_id=?,last_booking_slno=?,booking_cnt=1", [userid, booking.user_type, doctor_id, clinic_id, servicelocation_id, patient_name, patient_mobile, now, booking.booking_time, patient_date_of_birth, booking.patient_age, booking.patient_gender, booking.patient_address, booking.consult_date, booking.id, booking.today_booking_id], true);
                if (insertres.affectedRows > 0) {
                    DB.query("update booking set case_id=? where id=? limit 1", [insertres.insertId, booking_id]);
                }
                DB.query("insert into booking_case_users set case_id=?,user_id=?,user_type=?,last_booking_time=?,last_booking_id=?,last_booking_slno=?,last_booking_consult_time=?,doctor_id=?,clinic_id=?,service_loc_id=? ON DUPLICATE KEY UPDATE last_booking_time=?,last_booking_consult_time=?,last_booking_id=?,last_booking_slno=?,doctor_id=?,clinic_id=?,service_loc_id=?", [insertres.insertId, booking.userid, booking.user_type, booking.booking_time, booking.id, booking.today_booking_id, booking.consult_date, booking.doctor_id, booking.clinic_id, booking.servicelocation_id, booking.booking_time, booking.consult_date, booking.id, booking.today_booking_id, booking.doctor_id, booking.clinic_id, booking.servicelocation_id]);
            }
        }
        res.json(successResponse({}, "success"));
    },
    getTodaysAppointmentBookedDoctors: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("Something went wrong", res)
        }
        let today = get_current_datetime(true);
        let rows = await DB.get_rows("select clinics.name as clinic_name,doctor.name as doctor_name,t1.* from (select doctor_id,clinic_id,count(1) as total_booking,sum(if(booked_through='online',1,0)) as online,sum(if(booked_through!='online',1,0)) as offline,sum(if(status='waiting',1,0)) as booking_request,sum(if(follow_up_status in ('pending','viewed'),1,0)) as pending_followup from booking where city=? and date(booking_time)=? group by doctor_id,clinic_id) as t1 join doctor on t1.doctor_id=doctor.id left join clinics on t1.clinic_id=clinics.id order by t1.total_booking", [tokenInfo.bd, today]);
        return res.json(successResponse(rows, "Today's booked appointments"));
    },
    getTodaysPatientsDoctorList: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("Something went wrong", res)
        }
        let date = req.query.date ? <string>req.query.date : get_current_datetime(true);
        let rows = await DB.get_rows("select clinics.name as clinic_name,doctor.name as doctor_name,t1.* from (select doctor_id,clinic_id,count(1) as total_booking,sum(if(booked_through='online',1,0)) as online,sum(if(booked_through!='online',1,0)) as offline,sum(if(status='waiting',1,0)) as booking_request,sum(if(follow_up_status in ('pending','viewed'),1,0)) as pending_followup from booking where city=? and date(consult_date)=? group by doctor_id,clinic_id) as t1 join doctor on t1.doctor_id=doctor.id join clinics on t1.clinic_id=clinics.id order by t1.total_booking", [tokenInfo.bd, date]);
        return res.json(successResponse(rows, "Today's booked appointments"));
    },
    getAppointmentsDashboard: async (req: Request, res: Response) => {
        const validation: ValidationResult = requestParams.appointmentsDashboard.validate(req.query);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("Something went wrong", res)
        }
        const from_date = <string>req.query.from_date;
        const to_date = <string>req.query.to_date;
        // previous window of the same length, ending the day before from_date
        const days_in_range = moment(to_date).diff(moment(from_date), 'days') + 1;
        const prev_to_date = moment(from_date).subtract(1, 'days').format('YYYY-MM-DD');
        const prev_from_date = moment(from_date).subtract(days_in_range, 'days').format('YYYY-MM-DD');

        // sum() is null over an empty set, so every aggregate is coalesced to 0
        const totalsSql = `select count(1) as total_bookings,
            ifnull(sum(if(booked_through='online',1,0)),0) as online,
            ifnull(sum(if(booked_through!='online',1,0)),0) as offline,
            ifnull(sum(if(status='${BOOKING_STATUS.consulted}',1,0)),0) as consulted,
            ifnull(sum(if(status in (${BOOKING_STATUS.cancelled.map(() => '?').join(',')}),1,0)),0) as cancelled,
            ifnull(sum(if(status='${BOOKING_STATUS.no_show}',1,0)),0) as no_show,
            ifnull(sum(if(status='${BOOKING_STATUS.booking_request}',1,0)),0) as booking_requests_pending,
            ifnull(sum(if(follow_up_status in ('pending','viewed'),1,0)),0) as pending_followups
            from booking where city=? and date(booking_time) between ? and ?`;

        const [totals, previous_totals, day_wise, hour_wise, top_doctors] = await Promise.all([
            DB.get_row<TAppointmentTotals>(totalsSql, [...BOOKING_STATUS.cancelled, tokenInfo.bd, from_date, to_date]),
            DB.get_row<TAppointmentTotals>(totalsSql, [...BOOKING_STATUS.cancelled, tokenInfo.bd, prev_from_date, prev_to_date]),
            DB.get_rows(`select date(booking_time) as date,
                sum(if(booked_through='online',1,0)) as online,
                sum(if(booked_through!='online',1,0)) as offline
                from booking where city=? and date(booking_time) between ? and ?
                group by date(booking_time) order by date(booking_time)`, [tokenInfo.bd, from_date, to_date]),
            DB.get_rows(`select hour(booking_time) as hour,count(1) as total
                from booking where city=? and date(booking_time) between ? and ?
                group by hour(booking_time) order by hour(booking_time)`, [tokenInfo.bd, from_date, to_date]),
            DB.get_rows(`select clinics.name as clinic_name,doctor.name as doctor_name,t1.* from
                (select doctor_id,clinic_id,count(1) as total_booking,
                    sum(if(booked_through='online',1,0)) as online,
                    sum(if(booked_through!='online',1,0)) as offline
                    from booking where city=? and date(booking_time) between ? and ?
                    group by doctor_id,clinic_id) as t1
                join doctor on t1.doctor_id=doctor.id
                left join clinics on t1.clinic_id=clinics.id
                order by t1.total_booking desc limit 10`, [tokenInfo.bd, from_date, to_date]),
        ]);

        return res.json(successResponse({
            totals: totals || emptyAppointmentTotals(),
            previous_totals: previous_totals || null,
            day_wise,
            hour_wise,
            top_doctors
        }, "Appointments dashboard"));
    },
    getAppointmentsList: async (req: Request, res: Response) => {
        const validation: ValidationResult = requestParams.appointments.validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("Something went wrong", res)
        }
        let sql = "select " + BOOKING_LIST_COLUMNS + " from booking where city=? and vertical='DOCTOR'";
        let conditions: Array<string | number> = [tokenInfo.bd];
        if (req.body.consult_date) {
            sql += " and date(consult_date)=?";
            conditions.push(req.body.consult_date);
        }
        if (req.body.booking_date) {
            sql += " and date(booking_time)=?";
            conditions.push(req.body.booking_date);
        }
        if (req.body.consult_after) {
            sql += " and date(consult_date)>?";
            conditions.push(req.body.consult_after);
        }
        sql = withClinicAndReview(sql);
        conditions.push(tokenInfo.bid);
        sql += " order by booking_time desc";
        let rows = await DB.get_rows(sql, conditions);
        return res.json(successResponse(rows, "Appointments list"))
    },
    /**
     * Every booking made with this mobile number at this branch's clinics, newest consult first.
     * A mobile can be shared by family members, so rows may carry different patient names.
     */
    getPatientHistory: async (req: Request, res: Response) => {
        const validation: ValidationResult = requestParams.patientHistory.validate(req.query);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("Something went wrong", res)
        }
        let sql = "select " + BOOKING_LIST_COLUMNS + " from booking where patient_mobile=? and vertical='DOCTOR'";
        sql = withClinicAndReview(sql) + " order by t1.consult_date desc, t1.booking_time desc limit " + PATIENT_HISTORY_LIMIT;
        let rows = await DB.get_rows(sql, [req.query.patient_mobile as string, tokenInfo.bid]);
        return res.json(successResponse(rows, "Patient history"))
    },
    getPatientSymptomRecord: async (req: Request, res: Response) => {
        const validation: ValidationResult = Joi.object({
            booking_id: Joi.number().required()
        }).validate(req.query);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        let booking_id = parseInt(req.query.booking_id as string);
        let rows = await DB.get_rows("select * from patient_symptom_review where booking_id=?", [booking_id]);
        return res.json(successResponse(rows, "Patient symptom record"));
    },
    addPatientSymptomReview: async (req: Request, res: Response) => {
        const validation: ValidationResult = Joi.object({
            booking_id: Joi.number().required(),
            doctor_id: Joi.number().required(),
            symptoms: Joi.string().required(),
            no_of_days: Joi.string().required(),
            cured: Joi.string().valid("in_observation", "full_cured", "partial_cured").required(),
            cat_id: Joi.number().allow("")
        }).validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo, emp_info } = res.locals;
        if (!tokenInfo || !emp_info) {
            return unauthorizedResponse("Something went wrong", res);
        }
        let booking_id = req.body.booking_id;
        let symptoms = req.body.symptoms;
        let no_of_days = req.body.no_of_days;
        let cured = req.body.cured;
        let now = get_current_datetime();
        await DB.query("insert into patient_symptom_review set booking_id=?,doctor_id=?,symptoms=?,no_of_days=?,cured=?,cat_id=?,entry_time=?", [booking_id, req.body.doctor_id, symptoms, no_of_days, cured, req.body.cat_id ? req.body.cat_id : 0, now]);
        return res.json(successResponse({}, "Patient symptom review added successfully"))
    },
    updateSymptomReview: async (req: Request, res: Response) => {
        const validation: ValidationResult = Joi.object({
            booking_id: Joi.number().required(),
            doctor_id: Joi.number().required(),
            symptoms: Joi.string().required(),
            cured: Joi.string().valid("in_observation", "full_cured", "partial_cured").required(),
            cat_id: Joi.number().allow("")
        }).validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo, emp_info } = res.locals;
        if (!tokenInfo || !emp_info) {
            return unauthorizedResponse("Something went wrong", res);
        }
        let booking_id = req.body.booking_id;
        let symptoms = req.body.symptoms;
        let cured = req.body.cured;
        let now = get_current_datetime();
        let q = "update patient_symptom_review set cured=?"
        let conditions: Array<string | number> = [cured];
        if (req.body.cat_id) {
            q += ",cat_id=?";
            conditions.push(req.body.cat_id);
        }
        q += " where booking_id=? and doctor_id=? and symptoms=?";
        conditions.push(booking_id);
        conditions.push(req.body.doctor_id);
        conditions.push(symptoms);
        await DB.query(q, conditions);
        return res.json(successResponse({}, "Patient symptom review updated successfully"))
    },
    deleteSymptomReview: async (req: Request, res: Response) => {
        const validation: ValidationResult = Joi.object({
            booking_id: Joi.number().required(),
            doctor_id: Joi.number().required(),
            symptoms: Joi.string().required()
        }).validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo, emp_info } = res.locals;
        if (!tokenInfo || !emp_info) {
            return unauthorizedResponse("Something went wrong", res);
        }
        let booking_id = req.body.booking_id;
        let symptoms = req.body.symptoms;
        await DB.query("delete from patient_symptom_review where booking_id=? and doctor_id=? and symptoms=?", [booking_id, req.body.doctor_id, symptoms]);
        return res.json(successResponse({}, "Patient symptom review deleted successfully"))
    },
    submitAppointmentFeedBack: async (req: Request, res: Response) => {
        const validation: ValidationResult = Joi.object({
            rev_id: Joi.number().allow(""),
            booking_id: Joi.number().required(),
            userid: Joi.number().required(),
            doctor_id: Joi.number().required(),
            clinic_id: Joi.number().required(),
            service_loc_id: Joi.number().required(),
            rating: Joi.number().min(1).max(5).required(),
            experience: Joi.string().allow(""),
            review_tags: Joi.string().allow(""),
        }).validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("Something went wrong", res);
        }
        let booking_id = req.body.booking_id;
        let rating = req.body.rating;
        let experience = req.body.experience;
        let review_tags = req.body.review_tags || "";
        let now = get_current_datetime();
        let review_date = now;
        if (req.body.rev_id) {
            let updateRes: any = await DB.query("update booking_review set rating=?,experience=?,review_tags=?,review_date=?,status='unverified' where id=? and booking_id=? limit 1", [rating, experience, review_tags, review_date, req.body.rev_id, booking_id]);
            if (updateRes.affectedRows > 0) {
                res.json(successResponse({ rev_id: req.body.rev_id }, "Feedback updated successfully"))
                return;
            } else {
                res.json(serviceNotAcceptable("Something went wrong"))
                return;
            }
        } else {
            let userDetail = await DB.get_row<{ firstname: string, lastname: string }>("select firstname,lastname from users where id=?", [req.body.userid]);
            if (!userDetail) {
                return res.json(serviceNotAcceptable("User not found"))
            }
            let insertRes: any = await DB.query("insert into booking_review set booking_id=?,user_id=?,doctor_id=?,clinic_id=?,service_loc_id=?,rating=?,experience=?,review_tags=?,review_date=?,status='unverified',user_name=?", [booking_id, req.body.userid, req.body.doctor_id, req.body.clinic_id, req.body.service_loc_id, rating, experience, review_tags, review_date, `${userDetail.firstname} ${userDetail.lastname}`]);
            DB.query("update booking set ask_for_feedback=0 where id=? limit 1", [booking_id]);
            if (insertRes.affectedRows > 0) {
                res.json(successResponse({ rev_id: insertRes.insertId }, "Feedback submitted successfully"))
                return;
            } else {
                res.json(serviceNotAcceptable("Something went wrong"))
                return;
            }
        }
    },
    addFollowUpLog: async (req: Request, res: Response) => {
        const validation: ValidationResult = Joi.object({
            booking_id: Joi.number().required(),
            follow_up_status: Joi.string().valid('pending', 'done', 'recall', 'call_not_received', 'invalid_contact_no', 'not_required', 'viewed').required(),
            follow_up_note: Joi.string().allow("")
        }).validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo, emp_info } = res.locals;
        if (!tokenInfo || !emp_info) {
            return unauthorizedResponse("Something went wrong", res);
        }
        let booking_id = req.body.booking_id;
        let status = req.body.follow_up_status;
        let notes = req.body.follow_up_note || "";
        let now = get_current_datetime();
        let logEntry = {
            time: now,
            status,
            notes,
            emp_id: emp_info.id,
            emp_name: emp_info.first_name
        }
        let booking = await DB.get_row<{ follow_up_log: string | null }>("select follow_up_log from booking where id=?", [booking_id]);
        let follow_up_log_arr = booking && booking.follow_up_log ? JSON.parse(booking.follow_up_log) : [];
        follow_up_log_arr.push(logEntry);
        await DB.query("update booking set follow_up_status=?,follow_up_log=? where id=? limit 1", [status, JSON.stringify(follow_up_log_arr), booking_id]);
        return res.json(successResponse({}, "Follow up log added successfully"))
    },
    getAppointmentDetailUrl:async(req: Request, res: Response)=>{
        const validation: ValidationResult = Joi.object({
            booking_id: Joi.number().required(),
        }).validate(req.query);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        let booking_id = <string>req.query.booking_id;
        const encryptor = new CipEncodeDecode();
        let encryptBookingid=encryptor.encodeNumber(booking_id.toString(), "A");
        let bookingDetailLink = `https://careipro.com/check-status?case=appointment&id=${encryptBookingid}`;
        return res.json(successResponse({
            appointment_detail_url: bookingDetailLink,
            encoded_booking_id: encryptBookingid
        }, "message data fetched successfully"))
    },
    confirmBookingRequest:async(req: Request, res: Response)=>{
        const validation: ValidationResult = Joi.object({
            booking_id: Joi.number().required(),
            consulting_date: Joi.string().required(),
            consulting_time: Joi.string().required(),
            sl_no: Joi.string().required(),
        }).validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo, emp_info } = res.locals;
        if (!tokenInfo || !emp_info) {
            return unauthorizedResponse("Something went wrong", res);
        }
        let booking_id = req.body.booking_id;
        let consulting_time =moment(req.body.consulting_date + ' ' + req.body.consulting_time).format('YYYY-MM-DD HH:mm:ss');
        let sl_no = req.body.sl_no;
        let now = get_current_datetime();
        let booking = await DB.get_row<{ follow_up_log: string | null }>("select follow_up_log from booking where id=?", [booking_id]);
        let follow_up_log_arr = booking && booking.follow_up_log ? JSON.parse(booking.follow_up_log) : [];
        follow_up_log_arr.push({
            time: now,
            status: 'booking_request_confirmed',
            notes: `Booking confirmed for ${consulting_time} with sl no ${sl_no}`,
            emp_id: emp_info.id,
            emp_name: emp_info.first_name
        })
         DB.query("update booking set follow_up_log=? where id=? limit 1", [JSON.stringify(follow_up_log_arr), booking_id]);
         DB.query("update booking set consult_date=?,today_booking_id=?,status='confirmed' where id=? limit 1", [ consulting_time, sl_no, booking_id]);
        DB.query("update booking_detail set req_confirmed_by=?,req_confirmed_time=? where booking_id=?", [emp_info.id, now, booking_id]);
        return res.json(successResponse({}, "Booking confirmed successfully"));
    },
    cancellBookingRequest:async(req: Request, res: Response)=>{
        const validation: ValidationResult = Joi.object({
            booking_id: Joi.number().required(),
            cancel_type: Joi.string().required(),
        }).validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo, emp_info } = res.locals;
        if (!tokenInfo || !emp_info) {
            return unauthorizedResponse("Something went wrong", res);
        }
        let booking_id = req.body.booking_id;
        const cancel_type: string = req.body.cancel_type;
        let cancel_reason = "";
        let booking_status = "";
        if (!(cancel_type in appointmentBookingCancellReason)) {
            return res.json(serviceNotAcceptable("Invalid cancel type"));
        }
        const cancelEntry = appointmentBookingCancellReason[cancel_type as keyof typeof appointmentBookingCancellReason];
        cancel_reason = cancelEntry.reason;
        booking_status = cancelEntry.booking_status;
        let now = get_current_datetime();
        let booking = await DB.get_row<{ follow_up_log: string | null }>("select follow_up_log from booking where id=?", [booking_id]);
        let follow_up_log_arr = booking && booking.follow_up_log ? JSON.parse(booking.follow_up_log) : [];
        follow_up_log_arr.push({
            time: now,
            status: 'booking_request_cancelled',
            notes: `Booking cancelled: (${booking_status}) with reason: ${cancel_reason}`,
            emp_id: emp_info.id,
            emp_name: emp_info.first_name
        })
         DB.query("update booking set follow_up_log=? where id=? limit 1", [JSON.stringify(follow_up_log_arr), booking_id]);
         DB.query("update booking set status=? where id=? limit 1", [booking_status, booking_id]);
         DB.query("update booking_detail set req_cancelled_by=?,req_cancelled_time=?,req_cancell_reason=? where booking_id=?", [emp_info.id, now, `${cancel_type}:${cancel_reason}`, booking_id]);
        return res.json(successResponse({}, "Booking cancelled successfully"));
    },
    /** builds the rebook-link SMS text for display/copy, without sending anything */
    getRebookSmsContent: async (req: Request, res: Response) => {
        const validation: ValidationResult = requestParams.rebookSmsContent.validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo, emp_info } = res.locals;
        if (!tokenInfo || !emp_info) {
            return unauthorizedResponse("Something went wrong", res);
        }
        const result = await prepareRebookSms(req.body.booking_id, tokenInfo.bd);
        if (result.error) {
            return res.json(serviceNotAcceptable(result.error));
        }
        return res.json(successResponse({ message: result.message }, "Rebook SMS content generated"));
    },
    /** actually sends the rebook link to the mobile number staff typed in, via Jio, source='system' (no clinic SMS credit used) */
    sendRebookSms: async (req: Request, res: Response) => {
        const validation: ValidationResult = requestParams.sendRebookSms.validate(req.body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        const { tokenInfo, emp_info } = res.locals;
        if (!tokenInfo || !emp_info) {
            return unauthorizedResponse("Something went wrong", res);
        }
        const booking_id = req.body.booking_id;
        const mobile = req.body.mobile;
        const result = await prepareRebookSms(booking_id, tokenInfo.bd);
        if (result.error || !result.message) {
            return res.json(serviceNotAcceptable(result.error || "Something went wrong"));
        }
        const sendResult = await sendJioSms({
            mobile,
            message: result.message,
            sms_type: 'T',
            dlt_template_id: REBOOK_SMS_TEMPLATE.dlt_template_id,
            sender_id: REBOOK_SMS_TEMPLATE.sender_id,
            source: 'system',
            source_user_id: result.clinic_id || 0,
            tag: 'rebook_link_sms',
        });
        if (!sendResult.success) {
            return res.json(serviceNotAcceptable(sendResult.error || "Could not send SMS"));
        }
        return res.json(successResponse({ message: result.message }, "Rebook link sent successfully"));
    }
}
export default appointmentController;
