import e, { Router } from "express";
import {apiRateLimit,handelError,parseFormData,employeeValidation} from '../middleware';
const employeeRouter=Router();
import employeeController from "../controller/employee";
import employeeDeviceController from "../controller/employee-device";
//level 0 so an in-active employee still gets an answer (level 1 would reject them before the handler),
//and skipDeviceCheck so the session guard keeps working while a device is blocked
employeeRouter.get("/session-status",[apiRateLimit(5,10),employeeValidation(0,true)],handelError(employeeController.sessionStatus));
//branches of the logged-in employee, and moving the session between them; level 1 so a
//deactivated employee cannot switch their way into another branch
//skipDeviceCheck on both: allowed_device is per branch, so an employee blocked on a desktop in one
//branch may be perfectly entitled to use one in another. Gating the switch would trap them in the
//branch that blocked them. Switching does not widen anything - the destination branch's own policy
//is applied to their very next request.
employeeRouter.get("/my-branches",[apiRateLimit(10,10),employeeValidation(1,true)],handelError(employeeController.myBranches));
employeeRouter.post("/switch-branch",[apiRateLimit(10,20),employeeValidation(1,true)],handelError(employeeController.switchBranch));
employeeRouter.get("/employee-list",[apiRateLimit(5,10),employeeValidation(1)],handelError(employeeController.employeeList));
employeeRouter.post("/add-employee",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.addEmployee));
employeeRouter.get("/employee-detail",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.employeeDetail));
employeeRouter.post("/change-reporter",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.changeReportingEmployee));
employeeRouter.post("/set-branch-manager",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.setBranchManager));
employeeRouter.post("/assign-branches",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.assignBranches));
employeeRouter.post("/remove-branch",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.removeBranch));
employeeRouter.get("/delete-employee",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.deleteEmployee));
employeeRouter.post("/activate-employee",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.activateEmployee));
employeeRouter.post("/deactivate-employee",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.deActiveEmployee));
employeeRouter.post("/reset-password",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.resetPassword));
employeeRouter.post("/upload-profile-picture",[apiRateLimit(1,5),employeeValidation(1),parseFormData],handelError(employeeController.uploadProfilePicture));
employeeRouter.post("/upload-employee-document",[apiRateLimit(1,5),employeeValidation(1),parseFormData],handelError(employeeController.uploadEmployeeDocument));
employeeRouter.post("/delete-employee-document",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.deleteDocument));
employeeRouter.get("/department-list",[apiRateLimit(5,10),employeeValidation(1)],handelError(employeeController.departmentList));
employeeRouter.post("/update-department",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.updateDepartment));
employeeRouter.post("/update-sales-role",[apiRateLimit(1,5),employeeValidation(1)],handelError(employeeController.updateSalesRole));


//Device access.
//The employee's own three routes pass skipDeviceCheck, because they are the way out of being
//blocked: gate them and a restricted employee cannot even reach the screen that asks their manager
//for access. Every other route on this server is gated by default.
employeeRouter.get("/my-device-access",[apiRateLimit(10,10),employeeValidation(1,true)],handelError(employeeDeviceController.myDeviceAccess));
employeeRouter.post("/request-access",[apiRateLimit(3,60),employeeValidation(1,true)],handelError(employeeDeviceController.requestAccess));
employeeRouter.get("/my-access-requests",[apiRateLimit(10,10),employeeValidation(1,true)],handelError(employeeDeviceController.myAccessRequests));
employeeRouter.post("/cancel-access-request",[apiRateLimit(5,10),employeeValidation(1,true)],handelError(employeeDeviceController.cancelAccessRequest));
//manager side, gated normally
employeeRouter.get("/access-requests",[apiRateLimit(10,10),employeeValidation(1)],handelError(employeeDeviceController.pendingAccessRequests));
employeeRouter.post("/review-access-request",[apiRateLimit(10,10),employeeValidation(1)],handelError(employeeDeviceController.reviewAccessRequest));
employeeRouter.get("/employee-devices",[apiRateLimit(10,10),employeeValidation(1)],handelError(employeeDeviceController.employeeDevices));
employeeRouter.post("/approve-device",[apiRateLimit(5,10),employeeValidation(1)],handelError(employeeDeviceController.approveEmployeeDevice));
employeeRouter.post("/block-device",[apiRateLimit(5,10),employeeValidation(1)],handelError(employeeDeviceController.blockEmployeeDevice));
employeeRouter.post("/set-allowed-device",[apiRateLimit(5,10),employeeValidation(1)],handelError(employeeDeviceController.setAllowedDevice));

export default employeeRouter;