import mongoose, { Schema } from "mongoose";
import { COLL_CATEGORY_CITY_CONTENT } from "./collections";

/* What a category's listing page says about one city, written by that city's branch: an intro
   paragraph, the conditions its doctors treat, and the procedures done there with local prices.
   Local FAQs are not here, they stay in coll_category_details.faqs with a city on each.

   One document per category per city. city and state are stored lowercase, the way every other
   city keyed collection stores them. api.careipro.com reads this collection through a copy of
   this schema, keep the two in step. */
const categoryCityContentSchema = new Schema({
    cat_id: { type: Number, required: true },
    state: { type: String, required: true },
    city: { type: String, required: true },
    //may use {city} {listing_count} {fee_range} {min_fee} {max_fee}, filled from live data on the page
    intro: { type: String, default: "" },
    conditions: [{
        name: { type: String, required: true },
        description: { type: String, default: "" },
        //a careipro page or article about the condition, relative ("/articles/...") or absolute
        link: { type: String, default: "" },
    }],
    procedures: [{
        name: { type: String, required: true },
        //rupees. 0 means not given, so a procedure can show a "from" or "up to" price alone
        price_min: { type: Number, default: 0 },
        price_max: { type: Number, default: 0 },
        note: { type: String, default: "" },
    }],
    updated_by: { type: Number },
}, { timestamps: true });
categoryCityContentSchema.index({ cat_id: 1, city: 1 }, { unique: true });
export const CategoryCityContentModel = mongoose.model(COLL_CATEGORY_CITY_CONTENT, categoryCityContentSchema);
