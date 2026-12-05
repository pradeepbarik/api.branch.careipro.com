import axios from 'axios';
import { JIO_SMS_CONFIG } from '../config';
import { get_current_datetime } from './datetime';

/**
 * Sends one SMS through Jio TrueConnect and logs it in sms_message, same as
 * clinic-dashboard-api's sendJioSms, so these SMS show up in every existing SMS report.
 * DLT blocks a message that does not match the registered template, so `message` must be the
 * template text with only its {#var#} parts filled in.
 */
export type TJioSms = {
    mobile: string,
    message: string,
    sms_type: 'T' | 'P',
    dlt_template_id: string,
    sender_id: string,
    source: 'clinic' | 'system' | 'doctor',
    source_user_id: number,
    tag: string,
}

export const sendJioSms = async (sms: TJioSms): Promise<{ success: boolean, error?: string }> => {
    try {
        const { data } = await axios.post(JIO_SMS_CONFIG.api_url, {
            username: JIO_SMS_CONFIG.username,
            password: JIO_SMS_CONFIG.password,
            sender_id: sms.sender_id,
            to: sms.mobile,
            sms_type: sms.sms_type,
            dlt_entity_id: JIO_SMS_CONFIG.dlt_entity_id,
            dlt_template_id: sms.dlt_template_id,
            body: sms.message,
        }, {
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${JIO_SMS_CONFIG.api_token}` },
            timeout: 15000,
        });
        if (data?.status !== 'success') {
            return { success: false, error: data?.message || data?.status || 'Rejected by SMS gateway' };
        }
        await DB.query(
            "insert into sms_message set transaction_id=?,mobile_no=?,message=?,entry_time=?,status='pending',source=?,source_user_id=?,campaign_id=0,sms_type=?,dlt_template_id=?,tag=?",
            [data.transaction_id || '', sms.mobile, sms.message, get_current_datetime(), sms.source, sms.source_user_id, sms.sms_type, sms.dlt_template_id, sms.tag]
        );
        return { success: true };
    } catch (err: any) {
        return { success: false, error: err?.response?.data?.message || 'Could not reach the SMS gateway' };
    }
}
