/**
 * Read-only check of the clinic performance report aggregation against the dev databases.
 * Run with: npx ts-node src/test-clinic-performance-report.ts [clinic_id] [from_date] [to_date]
 */
import { IDbmethods, getDevelopmentDb, getDevelopmentMongoDb } from './db';
import {
    trafficForPeriod,
    reviewsForPeriod,
    previousPeriodOf,
    buildClinicPerformanceReport,
} from './controller/clinic-performance-report';
import fs from 'fs';

declare global {
    var DB: IDbmethods;
    var MONGODB: any;
}

const [, , clinicArg, fromArg, toArg] = process.argv;

const run = async () => {
    global.DB = getDevelopmentDb();
    global.MONGODB = await getDevelopmentMongoDb();

    const clinic_id = parseInt(clinicArg || "27");
    const from_date = fromArg || "2026-11-01";
    const to_date = toArg || "2026-11-30";
    const previous = previousPeriodOf(from_date, to_date);

    console.log(`clinic ${clinic_id}  ${from_date} -> ${to_date}`);
    console.log(`previous window: ${previous.from_date} -> ${previous.to_date}`);

    const clinic = await DB.get_row<{ id: number, name: string, branch_id: number }>(
        "select id,name,branch_id from clinics where id=?", [clinic_id]
    );
    console.log("clinic:", clinic?.name, "branch", clinic?.branch_id);

    const [current, prior, reviews] = await Promise.all([
        trafficForPeriod(clinic_id, from_date, to_date),
        trafficForPeriod(clinic_id, previous.from_date, previous.to_date),
        reviewsForPeriod(clinic_id, from_date, to_date),
    ]);

    console.log("\ntotals:", current.totals);
    console.log("previous totals:", prior.totals);
    console.log("days returned:", current.day_wise.length);
    console.log("\ndoctor_wise:");
    console.table(current.doctor_wise);
    console.log("traffic_sources:");
    console.table(current.traffic_sources);
    console.log("top_pages:");
    console.table(current.top_pages);
    console.log("reviews:", reviews);

    /* The doctor rows are a subset of clinic traffic, never a superset: if this trips, the
       doctor facet is double counting (an $unwind leaking into the page view sum). */
    const doctorViews = current.doctor_wise.reduce((sum: number, row: any) => sum + row.page_views, 0);
    const totalViews = current.totals?.page_views || 0;
    console.log(`\ncheck doctor views (${doctorViews}) <= clinic views (${totalViews}):`,
        doctorViews <= totalViews ? "PASS" : "FAIL");

    const doctorCalls = current.doctor_wise.reduce((sum: number, row: any) => sum + row.call_clicks, 0);
    const totalCalls = current.totals?.call_clicks || 0;
    console.log(`check doctor call clicks (${doctorCalls}) <= clinic call clicks (${totalCalls}):`,
        doctorCalls <= totalCalls ? "PASS" : "FAIL");

    const daySum = current.day_wise.reduce((sum: number, row: any) => sum + row.page_views, 0);
    console.log(`check day_wise views (${daySum}) == clinic views (${totalViews}):`,
        daySum === totalViews ? "PASS" : "FAIL");

    /* the payload exactly as the endpoint returns it, for rendering the printed sheet against */
    const payload = await buildClinicPerformanceReport(clinic_id, clinic?.branch_id || 1, from_date, to_date);
    const out = process.env.REPORT_JSON_OUT;
    if (out) {
        fs.writeFileSync(out, JSON.stringify(payload, null, 2));
        console.log("\nwrote payload to", out);
    }

    process.exit(0);
};

run().catch((error) => {
    console.error("failed:", error);
    process.exit(1);
});
