/**
 * An employee's private notes.
 *
 * Modelled on the reminders functions in model/task-management: one document per employee with the
 * notes in an array, addressed by their sub-document _id. Notes belong to the person, not to a
 * branch, so switching branches does not change what they see.
 */
import { Types } from "mongoose";
import { successResponse, serviceNotAcceptable, Iresponse } from "../../services/response";
import { get_current_datetime } from "../../services/datetime";
import getNotesModel from "../../management-mongo-schema/notes";

export type TNote = {
    id: string;
    title: string;
    content: string;
    created_at: Date;
    updated_at: Date;
};

const notesModel = {
    /**
     * Every note, most recently touched first - which on a phone is almost always the one wanted,
     * since a note is usually re-opened straight after being written.
     */
    getAllNotes: async (params: { emp_id: number }): Promise<Iresponse<{ notes: TNote[] }>> => {
        const NotesModel = getNotesModel();
        const doc = await NotesModel.findOne({ emp_id: parseInt(params.emp_id.toString()) }).lean() as any;
        let notes: TNote[] = [];
        if (doc && doc.notes) {
            notes = doc.notes.map((n: any) => ({
                id: n._id.toString(),
                title: n.title,
                content: n.content || '',
                created_at: n.created_at,
                updated_at: n.updated_at,
            }));
            notes.sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
        }
        return successResponse({ notes }, "Notes fetched successfully");
    },

    /** Returns the new note's id, so the caller can open it without re-reading the whole list. */
    createNote: async (params: { emp_id: number, title: string, content: string }): Promise<Iresponse<{ note_id: string } | {}>> => {
        const NotesModel = getNotesModel();
        const now = new Date(get_current_datetime());
        const doc = await NotesModel.findOneAndUpdate(
            { emp_id: parseInt(params.emp_id.toString()) },
            { $push: { notes: { title: params.title, content: params.content || '', created_at: now, updated_at: now } } },
            //upsert because the employee has no document until their first note
            { upsert: true, new: true }
        ).lean() as any;
        //the one just pushed is last in the array
        const created = doc?.notes?.[doc.notes.length - 1];
        return successResponse({ note_id: created?._id?.toString() || '' }, "Note created successfully");
    },

    /**
     * Update one note. Scoped by emp_id as well as note id, so a guessed id cannot reach another
     * employee's note; a miss is reported rather than silently doing nothing.
     */
    updateNote: async (params: { emp_id: number, note_id: string, title: string, content: string }): Promise<Iresponse<{} | null>> => {
        const NotesModel = getNotesModel();
        const result = await NotesModel.updateOne(
            { emp_id: parseInt(params.emp_id.toString()), 'notes._id': new Types.ObjectId(params.note_id) },
            {
                $set: {
                    'notes.$.title': params.title,
                    'notes.$.content': params.content || '',
                    'notes.$.updated_at': new Date(get_current_datetime()),
                }
            }
        );
        if (result.matchedCount === 0) {
            return serviceNotAcceptable("Note not found");
        }
        return successResponse({}, "Note saved");
    },

    deleteNote: async (params: { emp_id: number, note_id: string }): Promise<Iresponse<{}>> => {
        const NotesModel = getNotesModel();
        await NotesModel.updateOne(
            { emp_id: parseInt(params.emp_id.toString()) },
            { $pull: { notes: { _id: new Types.ObjectId(params.note_id) } } }
        );
        return successResponse({}, "Note deleted");
    },
};

export default notesModel;
