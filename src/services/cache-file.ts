import fs from 'fs';
import { cache_directory } from "../config"
import { DOCTORS_DETAIL_CACHE_DIR } from "../constants"
export const getCityCacheDir = (state: string, city: string, extraParams?: { market_name?: string, dir?: string }) => {
    if (extraParams && extraParams.market_name && extraParams.dir) {
        return `${cache_directory}/${state.toLowerCase().replace(" ", "-")}/${city.toLowerCase().replace(" ", "-")}/${extraParams.market_name.toLowerCase().replace(" ", "-")}/${extraParams.dir}/`;
    }else if(extraParams?.market_name){
        return `${cache_directory}/${state.toLowerCase().replace(" ", "-")}/${city.toLowerCase().replace(" ", "-")}/${extraParams.market_name.toLowerCase().replace(" ", "-")}/`;
    } else if (extraParams?.dir) {
        return `${cache_directory}/${state.toLowerCase().replace(" ", "-")}/${city.toLowerCase().replace(" ", "-")}/${extraParams.dir}/`;
    }
    return `${cache_directory}/${state.toLowerCase().replace(" ", "-")}/${city.toLowerCase().replace(" ", "-")}/`;
}
/* careipro.com serves a doctor's page from this json and only falls back to the live api while the
   file is missing, so anything shown there stays as it was until the file goes. Rebuilt on the next
   page view, and a doctor with nothing cached yet is not a failure, hence the silent unlink. */
export const clearDoctorDetailCache = (params: { state: string | null, city: string | null, service_loc_id: number }) => {
    if (!params.state || !params.city) return;
    const dir = getCityCacheDir(params.state, params.city, { dir: `${DOCTORS_DETAIL_CACHE_DIR}/SL${params.service_loc_id}` });
    fs.unlink(dir + "details.json", () => { });
}
export const getCacheDir = (params: { dir?: string } = {}) => {
    if (params.dir) {
        return `${cache_directory}/${params.dir}/`;
    }else{
        return `${cache_directory}/`;
    }
}