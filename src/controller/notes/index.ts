/**
 * An employee's private notes.
 *
 * This replaces a stub that logged the body to the console and returned a fixed string, and which
 * nothing ever called: the notes screen kept every note in component state, so notes did not
 * survive a refresh and never left the device they were typed on. These endpoints give them
 * somewhere to live.
 *
 * Notes are personal. Every handler takes the employee from the token and never from a parameter,
 * so there is no request shape that reads or writes someone else's notes.
 */
import { Request, Response } from "express";
import Joi from "joi";
import { parameterMissingResponse, unauthorizedResponse } from "../../services/response";
import notesModel from "../../model/notes";

const requestParams = {
    createNote: Joi.object({
        title: Joi.string().max(200).required(),
        content: Joi.string().allow('', null),
    }),
    updateNote: Joi.object({
        note_id: Joi.string().required(),
        title: Joi.string().max(200).required(),
        content: Joi.string().allow('', null),
    }),
    deleteNote: Joi.object({
        note_id: Joi.string().required(),
    }),
};

const notesController = {
    list: async (_req: Request, res: Response) => {
        const { tokenInfo, emp_info } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return;
        }
        const response = await notesModel.getAllNotes({ emp_id: tokenInfo.eid });
        res.status(response.code).json(response);
    },
    create: async (req: Request, res: Response) => {
        const { error } = requestParams.createNote.validate(req.body);
        if (error) { parameterMissingResponse(error.details[0].message, res); return; }
        const { tokenInfo, emp_info } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return;
        }
        const response = await notesModel.createNote({
            emp_id: tokenInfo.eid,
            title: req.body.title,
            content: req.body.content || '',
        });
        res.status(response.code).json(response);
    },
    update: async (req: Request, res: Response) => {
        const { error } = requestParams.updateNote.validate(req.body);
        if (error) { parameterMissingResponse(error.details[0].message, res); return; }
        const { tokenInfo, emp_info } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return;
        }
        const response = await notesModel.updateNote({
            emp_id: tokenInfo.eid,
            note_id: req.body.note_id,
            title: req.body.title,
            content: req.body.content || '',
        });
        res.status(response.code).json(response);
    },
    remove: async (req: Request, res: Response) => {
        const { error } = requestParams.deleteNote.validate(req.body);
        if (error) { parameterMissingResponse(error.details[0].message, res); return; }
        const { tokenInfo, emp_info } = res.locals;
        if (typeof tokenInfo === 'undefined' || typeof emp_info === 'undefined') {
            unauthorizedResponse("permission denied! Please login to access", res);
            return;
        }
        const response = await notesModel.deleteNote({ emp_id: tokenInfo.eid, note_id: req.body.note_id });
        res.status(response.code).json(response);
    },
};

export default notesController;
