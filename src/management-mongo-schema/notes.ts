import { Schema } from "mongoose";
const COLLECTION_NAME = 'coll_notes';

/**
 * An employee's private notes.
 *
 * One document per employee holding an array of notes, the same shape coll_reminders uses, so the
 * two read and query alike. Notes are personal - there is no branch_id and no sharing - which is
 * why emp_id alone is the key; a note written in one branch is still the same person's note after
 * they switch branches.
 *
 * Unlike reminders, a note is edited after it is written, so each carries updated_at.
 */
const NoteSchema = new Schema({
    emp_id: { type: Number, required: true, index: true },
    notes: [{
        title: { type: String, required: true },
        //HTML from the rich text editor, as the desktop and mobile note screens both write it
        content: { type: String, default: '' },
        created_at: { type: Date, default: Date.now },
        updated_at: { type: Date, default: Date.now }
    }]
});

const getNotesModel = () => {
    if (MANAGEMENT_DB.models[COLLECTION_NAME]) {
        return MANAGEMENT_DB.models[COLLECTION_NAME];
    }
    return MANAGEMENT_DB.model(COLLECTION_NAME, NoteSchema);
}

export default getNotesModel;
