import { Request, Response } from 'express';
import Joi, { ValidationResult } from 'joi';
import fs, { existsSync } from 'fs';
import path from 'path';
import { banner_path, dynamic_page_image_path } from '../constants';
import { FormdataRequest } from '../types';
import { unauthorizedResponse, parameterMissingResponse, successResponse, internalServerError } from '../services/response';
import settingModel from '../model/settngs';
import { get_current_datetime } from '../services/datetime';
import { uploadFileToServer } from '../services/file-upload';
import dynamicPageSettingsModel from '../model/settngs/page-settings';
import { CitySettingsModel } from '../mongo-schema/coll_city_settings';
const requestParams = {
    getCitySettings: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required()
    }),
    saveCitySettings: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required(),
        patient_support_contact_no: Joi.string().allow(''),
        patient_support_staff_name: Joi.string().allow(''),
        patient_support_email: Joi.string().trim().email().allow('').messages({
            'string.email': "Please enter a valid support email"
        }),
        support_time_message: Joi.string().allow(''),
        city_manager_name: Joi.string().allow(''),
        city_manager_contact_no: Joi.string().allow('')
    }),
    getPageSettings: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
    }),
    deletePageSettings: Joi.object({
        delete_section: Joi.number().required(),
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
        section_id: Joi.string().required()
    }),
    moveSection: Joi.object({
        move_section: Joi.number().required(),
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
        section_id: Joi.string().required(),
        direction: Joi.valid("up", "down").required()
    }),
    saveDoctorsPageSetting: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
        popular_specialists: Joi.array().items(Joi.number()),
        /* which position in the stored sections array this edit came from. Some sections (e.g.
           popular_doctors) have no persisted _id -- see saveHomePageSettings.section_index for why
           that makes matching by _id or content ambiguous, and position does not have that problem.
           Absent (null) when adding a new section. */
        section_index: Joi.number().min(0).allow(null),
        sections: Joi.array().items(Joi.object({
            // a banner-type section has neither a heading nor a view type, so both are left optional
            // rather than required, as they are for every other section schema in this file
            heading: Joi.string().allow(''),
            viewType: Joi.string().allow(''),
            enable: Joi.boolean().required(),
            /* specialist_ids, plural: that is the field the stored sections carry and the field the
               form sends. it was declared singular here, and since joi rejects what it does not
               know, every save of a doctors section was coming back "specialist_ids is not allowed" */
            specialist_ids: Joi.array().items(Joi.number()),
            section_type: Joi.string().required(),
            doctors_count: Joi.number().allow(0, ""),
            banners: Joi.array().items(Joi.object({
                img_url: Joi.string().allow(''),
                alt_text: Joi.string().allow(''),
                redirection_url: Joi.string().allow(''),
                send_enquiry: Joi.number().valid(0, 1),
                enquiry_data: Joi.any(),
                display_style: Joi.any()
            }))
        })),
        section: Joi.object({
            _id: Joi.string().allow(''),
            heading: Joi.string().allow(''),
            viewType: Joi.string().allow(''),
            enable: Joi.boolean().required(),
            //plural, as above: the stored sections and the form both use specialist_ids
            specialist_ids: Joi.array().items(Joi.number()),
            section_type: Joi.string().required(),
            doctors_count: Joi.number().allow(0, ""),
            /* a "banners" section carries promotional banners instead of a specialist listing, each
               with its own enquiry cta; the nested shapes are left open (Joi.any()) the same way
               saveHomePageSettings.section.cards is, since this content is edited outside this form
               and the schema should not go stale the next time a field is added to it */
            banners: Joi.array().items(Joi.object({
                img_url: Joi.string().allow(''),
                alt_text: Joi.string().allow(''),
                redirection_url: Joi.string().allow(''),
                send_enquiry: Joi.number().valid(0, 1),
                enquiry_data: Joi.any(),
                display_style: Joi.any()
            }))
        })
    }),
    saveClinicsPageSettings: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
        popular_specialists: Joi.array().items(Joi.number()),
        section: Joi.object({
            _id: Joi.string().allow(''),
            heading: Joi.string().required(),
            viewType: Joi.string().required(),
            enable: Joi.boolean().required(),
            cat_id: Joi.array().items(Joi.number()),
            section_type: Joi.string().required(),
            clinics_count: Joi.number().allow(0, "")
        })
    }),
    saveTestScanPageSettings: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
        popular_specialists: Joi.array().items(Joi.number()),
        section: Joi.object({
            _id: Joi.string().allow(''),
            heading: Joi.string().required(),
            viewType: Joi.string().required(),
            enable: Joi.boolean().required(),
            cat_id: Joi.array().items(Joi.number()),
            clinic_ids: Joi.array().items(Joi.number()),
            section_type: Joi.string().required(),
            centers_count: Joi.number().allow(0, "")
        })
    }),
    saveHomePageSettings: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
        categories: Joi.array().items(Joi.number()),
        verticals: Joi.array().items(),
        /* which position in the stored sections array this edit came from. At least one pair of
           sections in production share an _id (a pre-existing data defect), so matching the save
           by _id alone can silently update the wrong one; the array position the row was opened
           from is unambiguous regardless. Absent (null) when adding a new section. */
        section_index: Joi.number().min(0).allow(null),
        /* the home page carries years of sections the current form never grew editors for --
           top_banner, doctor_category, doctors, banners -- plus layout fields (itemViewType,
           itemWidth) on specialization sections. Editing any of these only needs to round-trip
           them unchanged, not validate their shape, so each is left as loose as the equivalent
           field already is elsewhere in this file (banners mirrors saveDoctorsPageSetting.section). */
        section: Joi.object({
            _id: Joi.string().allow(''),
            name: Joi.string().required(),
            heading: Joi.string().allow(''),
            viewType: Joi.string().allow(''),
            itemViewType: Joi.string().allow(''),
            itemWidth: Joi.string().allow(''),
            enable: Joi.boolean().required(),
            verticals: Joi.array().items(Joi.string()),
            specialist_ids: Joi.array().items(Joi.number()),
            doctor_ids: Joi.array().items(Joi.number()),
            clinic_ids: Joi.array().items(Joi.number()),
            specialist_id: Joi.alternatives().try(Joi.string().allow(''), Joi.number()),
            cards: Joi.any(),
            banners: Joi.array().items(Joi.object({
                img_url: Joi.string().allow(''),
                alt_text: Joi.string().allow(''),
                redirection_url: Joi.string().allow(''),
                send_enquiry: Joi.number().valid(0, 1),
                enquiry_data: Joi.any(),
                display_style: Joi.any()
            }))
        })
    }),
    saveCaretakersPageSetting: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
        popular_specialists: Joi.array().items(Joi.number()),
        section: Joi.object({
            _id: Joi.string().allow(''),
            heading: Joi.string().allow(""),
            viewType: Joi.string().allow(""),
            enable: Joi.boolean().required(),
            cat_id: Joi.array().items(Joi.number()),
            doctor_ids: Joi.array().items(Joi.number()),
            clinic_ids: Joi.array().items(Joi.number()),
            section_type: Joi.string().required(),
            listing_count: Joi.number().allow(0, "")
        })
    }),
    savePhysiotherapyPageSetting: Joi.object({
        state: Joi.string().required(),
        city: Joi.string().required(),
        page_name: Joi.string().required(),
        popular_specialists: Joi.array().items(Joi.number()),
        section: Joi.object({
            _id: Joi.string().allow(''),
            heading: Joi.string().allow(""),
            section_type: Joi.string().required(),
            viewType: Joi.string().allow(''),
            enable: Joi.boolean().required(),
            specialist_ids: Joi.array().items(Joi.number()),
            doctor_ids: Joi.array().items(Joi.number()),
            clinic_ids: Joi.array().items(Joi.number()),
            listing_count: Joi.number().allow(0, ""),
            banner: Joi.string().allow(''),
            banner_redirection_url: Joi.string().allow('')
        })
    }),
    updateShortVideo: Joi.object({
        id: Joi.number().allow(null, ''),
        page: Joi.string().required(),
        title: Joi.string().required(),
        video_link: Joi.string().required(),
        thumbnail: Joi.string().allow(''),
        display_order: Joi.number().required(),
        active: Joi.number().valid(0, 1).required(),
        /* "YYYY-MM-DD HH:MM:SS", or empty for a video with no end date */
        expire_at: Joi.string().allow('', null)
    }),
    deleteShortVideo: Joi.object({
        id: Joi.number().required()
    }),
    updateBanner: Joi.object({
        id: Joi.number(),
        alt_text: Joi.string().required(),
        device_type: Joi.valid("mobile", "desktop", "all").required(),
        display_order: Joi.number().required(),
        banner_img_url: Joi.string().allow(''),
        redirection_url: Joi.string().allow(''),
        page: Joi.string().required(),
    }),
    getDynamicPagesList: Joi.object({
        state: Joi.string(),
        city: Joi.string(),
        page_type: Joi.string().valid("ARTICLE", "FORM"),
        vertical: Joi.string(),
        globalPages: Joi.number().valid(0, 1).allow(""),
        lang: Joi.string().allow(''),
        category: Joi.string().allow('')
    }),
    uploadPageImage: Joi.object({
        page_id: Joi.string().required(),
        altText: Joi.string().required(),
        aspectRatio: Joi.string().required(),
        addToGallery: Joi.string().valid('true', 'false').optional()
    })
}
const settingsController = {
    /* Support contacts for a whole city, the fallback for clinics that have none of
       their own. Keyed by city, which is the collection's unique index. */
    getCitySettings: async (req: Request, res: Response) => {
        const { query }: { query: any } = req;
        const validation: ValidationResult = requestParams.getCitySettings.validate(query);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        let document = await CitySettingsModel.findOne({ city: query.city.toLowerCase() }).exec();
        res.json(successResponse(document, "success"));
    },
    saveCitySettings: async (req: Request, res: Response) => {
        const { body }: { body: any } = req;
        /* stripUnknown: a client posting back the loaded document (_id, createdAt, __v) still saves,
           and only the fields listed in the schema are ever written */
        const validation: ValidationResult = requestParams.saveCitySettings.validate(body, { stripUnknown: true });
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        /* upsert so the first save for a city creates the document */
        await CitySettingsModel.findOneAndUpdate(
            { city: body.city.toLowerCase() },
            {
                $set: {
                    state: body.state.toLowerCase(),
                    patient_support_contact_no: body.patient_support_contact_no,
                    patient_support_staff_name: body.patient_support_staff_name,
                    patient_support_email: (body.patient_support_email || "").trim().toLowerCase(),
                    support_time_message: body.support_time_message,
                    city_manager_name: body.city_manager_name,
                    city_manager_contact_no: body.city_manager_contact_no
                }
            },
            { upsert: true }
        ).exec();
        res.json(successResponse({}, "success"));
    },
    getPageSettings: async (req: Request, res: Response) => {
        const { query }: { query: any } = req;
        const validation: ValidationResult = requestParams.getPageSettings.validate(query);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        let data = await settingModel.getPageSettingsData({ state: query.state, city: query.city, page: query.page_name });
        res.json(successResponse(data, "succcess"))
    },
    savePageSettings: async (req: Request, res: Response) => {
        const { body }: { body: any } = req;
        if (body.delete_section) {
            const validation: ValidationResult = requestParams.deletePageSettings.validate(body);
            if (validation.error) {
                parameterMissingResponse(validation.error.details[0].message, res);
                return;
            }
            await settingModel.deleteSection({
                state: body.state,
                city: body.city,
                page: body.page_name,
                section_id: body.section_id
            })
            res.json(successResponse({}, "Section Deleted Successfully"))
            return;
        }
        if (body.move_section) {
            const validation: ValidationResult = requestParams.moveSection.validate(body);
            if (validation.error) {
                parameterMissingResponse(validation.error.details[0].message, res);
                return;
            }
            let moved = await settingModel.moveSection({
                state: body.state,
                city: body.city,
                page: body.page_name,
                section_id: body.section_id,
                direction: body.direction
            })
            res.json(successResponse({}, moved ? "Section Moved Successfully" : "Section is already at the end"))
            return;
        }
        if (body.page_name === 'home') {
            const validation: ValidationResult = requestParams.saveHomePageSettings.validate(body);
            if (validation.error) {
                parameterMissingResponse(validation.error.details[0].message, res);
                return;
            }
            await settingModel.saveHomePageData({
                state: body.state,
                city: body.city,
                specialists: body.categories,
                verticals: body.verticals,
                section: body.section,
                section_index: body.section_index
            });
        } else if (body.page_name === 'doctors') {
            const validation: ValidationResult = requestParams.saveDoctorsPageSetting.validate(body);
            if (validation.error) {
                parameterMissingResponse(validation.error.details[0].message, res);
                return;
            }
            await settingModel.saveDoctorPageData({
                state: body.state,
                city: body.city,
                popular_specialists: body.popular_specialists,
                sections: body.sections,
                section: body.section,
                section_index: body.section_index
            });
        } else if (body.page_name === 'clinics') {
            const validation: ValidationResult = requestParams.saveClinicsPageSettings.validate(body);
            if (validation.error) {
                parameterMissingResponse(validation.error.details[0].message, res);
                return;
            }
            await settingModel.saveClinicsPageData({
                state: body.state,
                city: body.city,
                popular_specialists: body.popular_specialists,
                section: body.section
            });
        } else if (body.page_name === "caretakers") {
            const validation: ValidationResult = requestParams.saveCaretakersPageSetting.validate(body);
            if (validation.error) {
                parameterMissingResponse(validation.error.details[0].message, res);
                return;
            }
            await settingModel.saveCaretakersPageData({
                state: body.state,
                city: body.city,
                popular_specialists: body.popular_specialists,
                section: body.section
            });
        } else if (body.page_name === "tests-scans") {
            const validation: ValidationResult = requestParams.saveTestScanPageSettings.validate(body);
            if (validation.error) {
                parameterMissingResponse(validation.error.details[0].message, res);
                return;
            }
            //stores under page "tests-scans"; savePhysiotherapyPageData is the page_name driven variant
            await settingModel.savePhysiotherapyPageData({
                state: body.state,
                city: body.city,
                page_name: body.page_name,
                popular_specialists: body.popular_specialists,
                section: body.section
            });
        } else if (body.page_name === "physiotherapy" || body.page_name === "petcare") {
            const validation: ValidationResult = requestParams.savePhysiotherapyPageSetting.validate(body);
            if (validation.error) {
                parameterMissingResponse(validation.error.details[0].message, res);
                return;
            }
            await settingModel.savePhysiotherapyPageData({
                state: body.state,
                city: body.city,
                page_name: body.page_name,
                popular_specialists: body.popular_specialists,
                section: body.section
            });
        }
        res.json(successResponse({}, "success"))
    },
    getDynamicPagesList: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { query }: { query: any } = req;
        let data = await dynamicPageSettingsModel.getPagesList({
            state: query.state ? query.state.toLowerCase() : tokenInfo.bs.toLowerCase(),
            city: query.city ? query.city.toLowerCase() : tokenInfo.bd.toLowerCase(),
            page_type: query.page_type,
            vertical: query.vertical,
            globalPages: query.globalPages == 1 ? true : false,
            lang: query.lang,
            category: query.category
        });
        res.status(data.code).json(data);
    },
    createDynamicPage: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body }: { body: any } = req;
        let data = await dynamicPageSettingsModel.createDynamicPage(body);
        res.status(data.code).json(data);
    },
    saveDynamicPageSettings: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body }: { body: any } = req;
        let updateRes = await dynamicPageSettingsModel.updatePageSettings({ updateData: body, _id: body._id, branch_state: tokenInfo.bs, branch_city: tokenInfo.bd });
        res.status(updateRes.code).json(updateRes)
    },
    getArticleCategories: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        let data = await dynamicPageSettingsModel.getArticleCategories();
        res.status(data.code).json(data);
    },
    createArticleCategory: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body }: { body: any } = req;
        let data = await dynamicPageSettingsModel.createArticleCategory(body.category);
        res.status(data.code).json(data);
    },
    uploadPageImage: async (req: FormdataRequest, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body, files } = req;
        if (!files || !files.image) {
            parameterMissingResponse("Image file is required", res);
            return;
        }
        const validation: ValidationResult = requestParams.uploadPageImage.validate(body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        if(existsSync(dynamic_page_image_path) === false){
            fs.mkdirSync(dynamic_page_image_path, { recursive: true });
        }
        let image_name = `${body.altText}-${body.page_id}`;
        image_name = image_name.replace(/[^a-zA-Z0-9\s]/g, '');
        image_name = image_name.replace(/\s/g, '-');
        image_name = image_name + path.extname(files.image.originalFilename);
        let oldPath = files.image.filepath;
        let new_path = `${dynamic_page_image_path}${image_name}`;
        try {
            await uploadFileToServer(oldPath, new_path)
        } catch (err: any) {
            internalServerError(err.message, res);
            return
        }
        // an image embedded inline in a section's rich-text content (addToGallery=false) only
        // needs the file on disk and its name back - it must not also be pushed onto the page's
        // own `images` gallery, or it renders twice: once in the page's image strip, once in the section.
        if (body.addToGallery === 'false') {
            res.status(200).json(successResponse({ image: image_name }, "Image uploaded successfully"));
            return;
        }
        let data = await dynamicPageSettingsModel.addPageImage({
            page_id: body.page_id,
            image: image_name,
            altText: body.altText,
            aspectRatio: body.aspectRatio
        });
        res.status(data.code).json(data);
    },
    deletePageImage: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body }: { body: any } = req;
        if (!body.page_id || !body.image) {
            parameterMissingResponse("page_id and image name are required", res);
            return;
        }
        let image_path = path.join(dynamic_page_image_path, body.image);
        if (fs.existsSync(image_path)) {
            fs.unlinkSync(image_path);
        }
        let data = await dynamicPageSettingsModel.deletePageImage({
            page_id: body.page_id,
            image: body.image
        });
        res.status(data.code).json(data);
    },
    getBanners: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access");
            return
        }
        let data = await settingModel.getSiteBannersData({ city: tokenInfo.bd });
        res.json(successResponse(data, "success"))
    },
    getShortVideos: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        let data = await settingModel.getShortVideosData({ city: tokenInfo.bd });
        res.json(successResponse(data, "success"))
    },
    /* Add or edit one short video for a page. Unlike a banner this carries no file: these are links
       to youtube shorts and the like, so the body is plain json and there is nothing to clean up on
       disk when one is removed. */
    updateShortVideo: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body } = req;
        const validation: ValidationResult = requestParams.updateShortVideo.validate(body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        /* an empty expiry has to reach the column as null, not as "": a datetime column takes the
           empty string as a zero date, which then reads as long expired */
        const expire_at = body.expire_at ? body.expire_at : null;
        if (body.id) {
            /* the city is in the where clause as well as the id so a branch cannot edit another
               city's video by guessing an id */
            await DB.query(
                "update site_short_videos set page=?,title=?,video_link=?,thumbnail=?,display_order=?,active=?,expire_at=? where id=? and city=?",
                [body.page, body.title, body.video_link, body.thumbnail || '', body.display_order, body.active, expire_at, body.id, tokenInfo.bd]
            );
            res.json(successResponse({}, "Short video updated successfully"));
            return;
        }
        let now = get_current_datetime();
        await DB.query(
            "INSERT INTO site_short_videos (city,page,title,video_link,thumbnail,display_order,active,expire_at,branch_id,upload_time) VALUES (?,?,?,?,?,?,?,?,?,?)",
            [tokenInfo.bd, body.page, body.title, body.video_link, body.thumbnail || '', body.display_order, body.active, expire_at, tokenInfo.bid, now]
        );
        res.json(successResponse({}, "Short video added successfully"));
    },
    deleteShortVideo: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body } = req;
        const validation: ValidationResult = requestParams.deleteShortVideo.validate(body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        await DB.query("delete from site_short_videos where id = ? and city = ?", [body.id, tokenInfo.bd]);
        res.json(successResponse({}, "Short video deleted successfully"));
    },
    updateBanner: async (req: FormdataRequest, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body, files } = req;
        const validation: ValidationResult = requestParams.updateBanner.validate(body);
        if (validation.error) {
            parameterMissingResponse(validation.error.details[0].message, res);
            return;
        }
        let image_name = '';
        if (body.banner_img_url) {
            image_name = body.banner_img_url;
        }
        if (!body.banner_img_url && files.banner) {
            let oldPath = files.banner.filepath;
            image_name = `${body.alt_text}-${body.page}`;
            image_name = image_name.replace(/[^a-zA-Z0-9\s]/g, '');
            image_name = image_name.replace(/\s/g, '-');
            image_name = image_name + path.extname(files.banner.originalFilename);
            let new_path = `${banner_path}/${image_name}`;
            try {
                await uploadFileToServer(oldPath, new_path)
            } catch (err: any) {
                internalServerError(err.message, res);
                return
            }
        }
        let now = get_current_datetime();
        if (body.id) {

        } else {
            await DB.query("INSERT INTO site_banners (image,alt_text,device_type,branch_id,link,active,display_order,city,page,upload_time) VALUES (?,?,?,?,?,?,?,?,?,?)", [image_name, body.alt_text, body.device_type, tokenInfo.bid, body.redirection_url, 1, body.display_order, tokenInfo.bd, body.page, now]);
            res.json(successResponse({}, "Banner added successfully"));
            return;
        }
        res.json(successResponse({}, "Banner updated successfully"));
    },
    deleteBanner: async (req: Request, res: Response) => {
        const { tokenInfo } = res.locals;
        if (typeof tokenInfo === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return
        }
        const { body } = req;
        if (!body.id) {
            parameterMissingResponse("Banner id is required", res);
            return;
        }
        let banner = await DB.get_row<{ image: string }>("select image from site_banners where id = ? and city = ?", [body.id, tokenInfo.bd]);
        if (banner) {
            // Only delete if banner.image is not a URL
            if (!/^https?:\/\//i.test(banner.image)) {
                let image_path = path.join(banner_path, banner.image);
                if (fs.existsSync(image_path)) {
                    fs.unlinkSync(image_path);
                }
            }
        }
        await DB.query("delete from site_banners where id = ? and city = ?", [body.id, tokenInfo.bd]);
        res.json(successResponse({}, "Banner deleted successfully"));
    }
}
export default settingsController;