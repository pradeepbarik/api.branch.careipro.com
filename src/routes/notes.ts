import { Router } from "express";
import { apiRateLimit, handelError, employeeValidation } from '../middleware';
import notesController from "../controller/notes";
const notesRouter = Router();
//Notes are private to the employee, so every route needs an active one: the previous /create had no
//employeeValidation at all, which meant no identity to file a note under.
notesRouter.get("/list", [apiRateLimit(10, 10), employeeValidation(1)], handelError(notesController.list));
notesRouter.post("/create", [apiRateLimit(5, 10), employeeValidation(1)], handelError(notesController.create));
notesRouter.post("/update", [apiRateLimit(10, 10), employeeValidation(1)], handelError(notesController.update));
notesRouter.post("/delete", [apiRateLimit(5, 10), employeeValidation(1)], handelError(notesController.remove));
export default notesRouter;
