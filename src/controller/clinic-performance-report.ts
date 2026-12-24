import { Request, Response } from "express";
import Joi, { ValidationResult } from "joi";
import { parameterMissingResponse, successResponse, unauthorizedResponse, forbiddenResponse } from "../services/response";
import siteVisiterLogModel from "../mongo-schema/coll_site_visiter_logs";
import { getDateTime, dateFormat } from "../services/datetime";

/**
 * The shareable clinic performance report - the one staff hand to a clinic as a PDF.
 *
 * Deliberately separate from getClinicTraffic, which backs the internal Traffic & Clicks
 * screen: this one is clinic facing, so it only counts real clicks (ev_tp 'click', which
 * leaves out page_dwell impressions), it breaks every number down by doctor, and it
 * repeats the whole aggregation over the preceding window so each figure can carry a
 * "vs last period" change.
 */
const reqSchema = {
    getClinicPerformanceReport: Joi.object({
        clinic_id: Joi.number().required(),
        from_date: Joi.string().required(),
        to_date: Joi.string().required(),
    })
};

type TClinicRow = {
    id: number;
    name: string;
    bid: string;
    city: string;
    locality: string;
    location: string;
    mobile: string;
    whatsapp_number: string | null;
    logo: string;
};

type TPeriodTotals = {
    page_views: number;
    unique_visiters: number;
    call_clicks: number;
    whatsapp_clicks: number;
    direction_clicks: number;
};

const emptyTotals = (): TPeriodTotals => ({
    page_views: 0,
    unique_visiters: 0,
    call_clicks: 0,
    whatsapp_clicks: 0,
    direction_clicks: 0,
});

/**
 * Counts one event name on a single visit document. Clicks live in an array on the
 * visit, so counting them with $filter keeps page views and clicks in the same
 * $group - an $unwind would multiply the page view count by the number of events.
 */
const clickCount = (ev_nm: string) => ({
    $size: {
        $filter: {
            input: { $ifNull: ["$events", []] },
            as: "e",
            cond: { $and: [{ $eq: ["$$e.ev_tp", "click"] }, { $eq: ["$$e.ev_nm", ev_nm] }] }
        }
    }
});

const clickFields = {
    call_clicks: clickCount("call_click"),
    whatsapp_clicks: clickCount("whatsapp_click"),
    direction_clicks: clickCount("direction_click"),
};

const sumClicks = {
    call_clicks: { $sum: "$call_clicks" },
    whatsapp_clicks: { $sum: "$whatsapp_clicks" },
    direction_clicks: { $sum: "$direction_clicks" },
};

const pageViews = { $sum: { $ifNull: ["$visit_count", 1] } };

/**
 * Every date in this report is an Indian calendar date.
 *
 * visit_time is stored as a UTC instant, so the day boundaries and the day grouping both have
 * to be pinned to the same zone or they disagree: a visit at 05:02 IST is 23:32 UTC the day
 * before, and a plain $dayOfMonth would file it under yesterday. The offset is written into
 * the boundary strings rather than left to the server's own clock, so the report does not
 * change shape if the API host runs on UTC.
 */
const REPORT_TIMEZONE = "Asia/Kolkata";
const IST_OFFSET = "+05:30";
const dayStart = (date: string) => new Date(`${date}T00:00:00.000${IST_OFFSET}`);
const dayEnd = (date: string) => new Date(`${date}T23:59:59.999${IST_OFFSET}`);
/**
 * Referers that are not somewhere a patient found the clinic: the payment gateway bouncing a
 * visitor back after paying, and developer machines. Listing these as traffic sources would
 * invite a clinic to read them as a channel.
 */
const EXCLUDED_REFERER = /cashfree|razorpay|phonepe|paytm|localhost|127\.0\.0\.1/i;

/** Hosts shown under one name, so the clinic reads a channel rather than a hostname. */
const SOURCE_LABELS: Array<[RegExp, string]> = [
    [/google/i, "Google"],
    [/bing/i, "Bing"],
    [/duckduckgo/i, "DuckDuckGo"],
    [/yahoo/i, "Yahoo"],
    [/facebook|fb\.com|fb\.me/i, "Facebook"],
    [/instagram/i, "Instagram"],
    [/youtube/i, "YouTube"],
    [/whatsapp|wa\.me/i, "WhatsApp"],
    [/t\.co|twitter|x\.com/i, "X / Twitter"],
    [/linkedin/i, "LinkedIn"],
    [/telegram/i, "Telegram"],
];

/** The grouping key for traffic sources: a friendly channel name, or the bare host if unknown. */
const trafficSourceLabel = {
    $let: {
        vars: { host: { $toLower: { $ifNull: ["$referer_host", ""] } } },
        in: {
            $switch: {
                branches: [
                    {
                        case: { $or: [{ $eq: ["$$host", ""] }, { $eq: ["$is_internal_referer", true] }] },
                        then: "direct"
                    },
                    ...SOURCE_LABELS.map(([regex, label]) => ({
                        case: { $regexMatch: { input: "$$host", regex } },
                        then: label
                    })),
                ],
                default: "$$host"
            }
        }
    }
};

/** Calendar day parts of visit_time in report time, for grouping. */
const istPart = (part: '$year' | '$month' | '$dayOfMonth') => ({
    [part]: { date: "$visit_time", timezone: REPORT_TIMEZONE }
});

/**
 * The window of the same length immediately before the one asked for, so a 1-30 Nov
 * report compares against 1-31 Oct rather than a fixed calendar month.
 */
export const previousPeriodOf = (from_date: string, to_date: string) => {
    const from = getDateTime(from_date);
    const to = getDateTime(to_date);
    const days = to.diff(from, 'days') + 1;
    return {
        from_date: from.clone().subtract(days, 'days').format(dateFormat),
        to_date: from.clone().subtract(1, 'days').format(dateFormat),
    };
};

/** Traffic, clicks and their doctor split for one window. Exported so it can be exercised directly. */
export const trafficForPeriod = async (clinic_id: number, from_date: string, to_date: string) => {
    const [result] = await siteVisiterLogModel.aggregate([
        {
            $match: {
                visit_time: { $gte: dayStart(from_date), $lte: dayEnd(to_date) },
                clinic_id,
                device: { $ne: "bot" }
            }
        },
        {
            $addFields: {
                ...clickFields,
                visiter_key: {
                    $cond: [
                        { $gt: ["$user_id", 0] },
                        { $concat: ["u", { $toString: "$user_id" }] },
                        { $concat: ["g", { $toString: "$guid" }] }
                    ]
                }
            }
        },
        {
            $facet: {
                totals: [
                    {
                        $group: {
                            _id: null,
                            page_views: pageViews,
                            visiters: { $addToSet: "$visiter_key" },
                            ...sumClicks
                        }
                    },
                    { $project: { _id: 0, page_views: 1, call_clicks: 1, whatsapp_clicks: 1, direction_clicks: 1, unique_visiters: { $size: "$visiters" } } }
                ],
                day_wise: [
                    {
                        $group: {
                            _id: { year: istPart('$year'), month: istPart('$month'), day: istPart('$dayOfMonth') },
                            page_views: pageViews,
                            visiters: { $addToSet: "$visiter_key" },
                            ...sumClicks
                        }
                    },
                    { $sort: { "_id.year": 1, "_id.month": 1, "_id.day": 1 } },
                    {
                        $project: {
                            _id: 0, period: "$_id", page_views: 1, call_clicks: 1, whatsapp_clicks: 1, direction_clicks: 1,
                            unique_visiters: { $size: "$visiters" }
                        }
                    }
                ],
                doctor_wise: [
                    { $match: { doctor_id: { $gt: 0 } } },
                    {
                        $group: {
                            _id: "$doctor_id",
                            page_views: pageViews,
                            visiters: { $addToSet: "$visiter_key" },
                            ...sumClicks
                        }
                    },
                    { $sort: { page_views: -1 } },
                    {
                        $project: {
                            _id: 0, doctor_id: "$_id", page_views: 1, call_clicks: 1, whatsapp_clicks: 1, direction_clicks: 1,
                            unique_visiters: { $size: "$visiters" }
                        }
                    }
                ],
                traffic_sources: [
                    /* A payment gateway or a developer machine sending the visitor back is not a
                       place the clinic was found, so those hosts are dropped rather than listed
                       as a source the clinic might try to get more out of. */
                    { $match: { referer_host: { $not: EXCLUDED_REFERER } } },
                    {
                        $group: {
                            /* Normalised before grouping, so google.com and the Android Google app
                               land in one Google row instead of two the clinic has to add up. */
                            _id: trafficSourceLabel,
                            page_views: pageViews,
                            visiters: { $addToSet: "$visiter_key" }
                        }
                    },
                    { $sort: { page_views: -1 } },
                    { $limit: 8 },
                    { $project: { _id: 0, source: "$_id", page_views: 1, unique_visiters: { $size: "$visiters" } } }
                ],
                /* No visitor-city facet: the city on a visit log is the city in the page's own URL,
                   not where the visitor was, so for one clinic it is a constant and reporting it
                   as "visitor cities" would be untrue. */
                top_pages: [
                    {
                        $group: {
                            _id: "$page_name",
                            page_views: pageViews,
                            visiters: { $addToSet: "$visiter_key" }
                        }
                    },
                    { $sort: { page_views: -1 } },
                    { $limit: 10 },
                    { $project: { _id: 0, page_name: "$_id", page_views: 1, unique_visiters: { $size: "$visiters" } } }
                ]
            }
        }
    ]);
    return {
        totals: result?.totals?.[0] || null,
        day_wise: result?.day_wise || [],
        doctor_wise: result?.doctor_wise || [],
        traffic_sources: result?.traffic_sources || [],
        top_pages: result?.top_pages || [],
    };
};

/** Verified reviews left during the period, by review_date - the date the patient wrote it. */
export const reviewsForPeriod = async (clinic_id: number, from_date: string, to_date: string) => {
    const rows = await DB.get_rows<{
        doctor_id: number, total_reviews: number, avg_rating: number,
        one_star: number, two_star: number, three_star: number, four_star: number, five_star: number
    }>(
        `select doctor_id,count(1) as total_reviews,avg(rating) as avg_rating,
         sum(if(rating=1,1,0)) as one_star,sum(if(rating=2,1,0)) as two_star,sum(if(rating=3,1,0)) as three_star,
         sum(if(rating=4,1,0)) as four_star,sum(if(rating=5,1,0)) as five_star
         from booking_review where clinic_id=? and status='verified' and date(review_date)>=? and date(review_date)<=? group by doctor_id`,
        [clinic_id, from_date, to_date]
    );
    return (rows || []).map((row) => ({
        doctor_id: Number(row.doctor_id),
        total_reviews: Number(row.total_reviews) || 0,
        avg_rating: Number(row.avg_rating) || 0,
        one_star: Number(row.one_star) || 0,
        two_star: Number(row.two_star) || 0,
        three_star: Number(row.three_star) || 0,
        four_star: Number(row.four_star) || 0,
        five_star: Number(row.five_star) || 0,
    }));
};

/**
 * Assembles the whole report payload. Kept apart from the request handler so the report can be
 * built and inspected without going through HTTP and an employee token.
 * Returns null when the clinic is not under the given branch.
 */
export const buildClinicPerformanceReport = async (clinic_id: number, branch_id: number, from_date: string, to_date: string) => {
    /* This report leaves the building as a PDF the clinic keeps, so the clinic has to belong
       to the staff member's own branch - the internal traffic screen never checked this. */
    const clinic = await DB.get_row<TClinicRow>(
        "select id,name,bid,city,locality,location,mobile,whatsapp_number,logo from clinics where id=? and branch_id=?",
        [clinic_id, branch_id]
    );
    if (!clinic) return null;

    const previous = previousPeriodOf(from_date, to_date);
    const [current, prior, reviews, doctors] = await Promise.all([
        trafficForPeriod(clinic_id, from_date, to_date),
        trafficForPeriod(clinic_id, previous.from_date, previous.to_date),
        reviewsForPeriod(clinic_id, from_date, to_date),
        DB.get_rows<{ id: number, name: string }>(
            "select id,name from doctor where clinic_id=? and branch_id=?",
            [clinic_id, branch_id]
        ),
    ]);

    const doctorName = new Map<number, string>((doctors || []).map((d) => [Number(d.id), d.name]));
    const sumOf = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((total, row) => total + pick(row), 0);

    const buildTotals = (traffic: Awaited<ReturnType<typeof trafficForPeriod>>): TPeriodTotals => ({
        ...emptyTotals(),
        ...(traffic.totals || {}),
    });

    /* Keyed off both sources: a doctor can pick up a review in a period that brought their
       page no traffic, and the row is still worth showing. */
    const doctorIds = new Set<number>([
        ...current.doctor_wise.map((row: any) => Number(row.doctor_id)),
        ...reviews.map((row) => row.doctor_id),
    ]);
    const doctor_wise = Array.from(doctorIds)
        /* Old visit logs still point at doctors who have since been removed from the clinic.
           Their traffic is real and stays in the clinic total, but a row the clinic cannot put a
           name to - "Doctor #547" - is worse than no row, so it is not listed separately. */
        .filter((id) => id > 0 && doctorName.has(id))
        .map((doctor_id) => {
            const traffic = current.doctor_wise.find((row: any) => Number(row.doctor_id) === doctor_id);
            const review = reviews.find((row) => row.doctor_id === doctor_id);
            return {
                doctor_id,
                doctor_name: doctorName.get(doctor_id) as string,
                page_views: traffic?.page_views || 0,
                unique_visiters: traffic?.unique_visiters || 0,
                call_clicks: traffic?.call_clicks || 0,
                whatsapp_clicks: traffic?.whatsapp_clicks || 0,
                direction_clicks: traffic?.direction_clicks || 0,
                total_reviews: review?.total_reviews || 0,
                avg_rating: review?.avg_rating || 0,
            };
        })
        .sort((a, b) => b.page_views - a.page_views || b.call_clicks - a.call_clicks);

    const totalReviews = sumOf(reviews, (r) => r.total_reviews);
    return {
        clinic: {
            id: clinic.id,
            name: clinic.name,
            bid: clinic.bid,
            city: clinic.city,
            locality: clinic.locality,
            location: clinic.location,
            mobile: clinic.mobile,
            /* only 11 of 148 clinics have a separate whatsapp number, so the caller falls back
               to the main mobile; sent as-is rather than resolved here because the staff screen
               is what decides whether the number can take a whatsapp message at all */
            whatsapp_number: clinic.whatsapp_number,
            logo: clinic.logo,
        },
        period: { from_date, to_date },
        previous_period: previous,
        summary: buildTotals(current),
        previous_summary: buildTotals(prior),
        day_wise: current.day_wise,
        doctor_wise,
        traffic_sources: current.traffic_sources,
        top_pages: current.top_pages,
        reviews: {
            total_reviews: totalReviews,
            /* weighted by each doctor's review count, so a doctor with one 5 star review does not
               pull the clinic average as hard as one with forty */
            avg_rating: totalReviews > 0 ? sumOf(reviews, (r) => r.avg_rating * r.total_reviews) / totalReviews : 0,
            one_star: sumOf(reviews, (r) => r.one_star),
            two_star: sumOf(reviews, (r) => r.two_star),
            three_star: sumOf(reviews, (r) => r.three_star),
            four_star: sumOf(reviews, (r) => r.four_star),
            five_star: sumOf(reviews, (r) => r.five_star),
        },
        /* Direction links are now tracked on the clinic profile, doctor profile, booking and
           medicine store pages, but that went live well after call and whatsapp tracking did.
           A period that ends before the change under-reports, and there is no way to tell that
           from the number itself, so the report carries the caveat instead of implying a
           complete count. Drop this note once every reported period starts after the change. */
        coverage_notes: {
            direction_clicks: "Direction tracking was extended across the site in Dec 2026; earlier periods under-report",
        },
    };
};

const clinicPerformanceReportController = {
    getClinicPerformanceReport: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (!tokenInfo) {
            return unauthorizedResponse("permission denied! Please login to access", res);
        }
        const { query }: { query: any } = req;
        const validation: ValidationResult = reqSchema.getClinicPerformanceReport.validate(query);
        if (validation.error) {
            return parameterMissingResponse(validation.error.details[0].message, res);
        }
        const clinic_id = parseInt(query.clinic_id);
        const from_date: string = query.from_date;
        const to_date: string = query.to_date;
        if (!getDateTime(from_date).isValid() || !getDateTime(to_date).isValid()) {
            return parameterMissingResponse("from_date and to_date must be YYYY-MM-DD dates", res);
        }
        if (getDateTime(to_date).isBefore(getDateTime(from_date))) {
            return parameterMissingResponse("to_date cannot be before from_date", res);
        }
        try {
            const report = await buildClinicPerformanceReport(clinic_id, tokenInfo.bid, from_date, to_date);
            if (!report) {
                return forbiddenResponse("This clinic is not under your branch", null, res);
            }
            res.json(successResponse(report, "Clinic performance report"));
        } catch (error) {
            console.error("Error building clinic performance report:", error);
            res.status(500).json({ message: "Internal server error" });
        }
    },
};

export default clinicPerformanceReportController;
