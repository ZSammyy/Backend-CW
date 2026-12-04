// Load environment values before creating the database connection.
require("dotenv").config();

const path = require("path");
const express = require("express");
const cors = require("cors");
const { MongoClient, ObjectId } = require("mongodb");

const app = express();
const port = process.env.PORT || 3000;
const dbName = "CWhubbase";

// Stop early if the database URI is missing from the environment.
if (!process.env.MONGODB_URI) {
    console.error("MONGODB_URI is missing from the environment.");
    process.exit(1);
}

// One shared MongoDB client for all route handlers.
const client = new MongoClient(process.env.MONGODB_URI);
let db;

// Enable CORS and JSON body parsing for the frontend.
app.use(cors());
app.use(express.json());

// Log every request for debugging.
app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
    next();
});

// Serve static images from the images folder.
app.use(
    "/images",
    express.static(path.join(__dirname, "images"), { fallthrough: false })
);

// Return a JSON 404 when an image is missing.
app.use("/images", (error, req, res, next) => {
    if (res.headersSent) {
        return next(error);
    }

    if (error.status === 404) {
        return res.status(404).json({ error: "Image not found." });
    }

    next(error);
});

// Health check endpoint.
app.get("/", (req, res) => {
    res.send("CWhub server is running.");
});

// Normalize timetable records so old and new lesson formats share one shape.
function getScheduleOptions(lesson) {
    if (Array.isArray(lesson.scheduleOptions) && lesson.scheduleOptions.length > 0) {
        return lesson.scheduleOptions.map((option, index) => ({
            ...option,
            id: String(option.id || `option-${index + 1}`),
            label: option.label || `Option ${index + 1}`,
            space: Number.isFinite(Number(option.space))
                ? Number(option.space)
                : 0,
            sessions: Array.isArray(option.sessions) ? option.sessions : []
        }));
    }

    return [
        {
            id: "default",
            label: "Current timetable",
            space: Number(lesson.space) || 0,
            sessions: Array.isArray(lesson.sessions) ? lesson.sessions : []
        }
    ];
}

// Convert old and new order formats into consistent lesson/option pairs.
function getSelectionsFromOrder(order) {
    if (Array.isArray(order.lessonSelections)) {
        return order.lessonSelections.map(selection => ({
            lessonId: String(selection.lessonId),
            optionId: String(selection.optionId || "default")
        }));
    }

    return (order.lessonIDs || []).map(lessonId => ({
        lessonId: String(lessonId),
        optionId: "default"
    }));
}

// Evenly distribute total spaces across options, giving remainder to the first options.
function distributeSpaces(total, options) {
    if (!options.length) {
        return [];
    }

    const spacesPerOption = Math.floor(total / options.length);
    const remainingSpaces = total % options.length;

    return options.map((option, index) => ({
        ...option,
        space: spacesPerOption + (index < remainingSpaces ? 1 : 0)
    }));
}

// Atomically reserve one space for a timetable option to prevent overbooking.
async function reserveScheduleOption(lessonId, optionId) {
    const lessonObjectId = new ObjectId(lessonId);
    const lesson = await db.collection("Lessons").findOne({
        _id: lessonObjectId
    });

    if (!lesson) {
        return {
            ok: false,
            message: "A selected lesson could not be found."
        };
    }

    // For option-based lessons, decrement both the option and the total space.
    if (Array.isArray(lesson.scheduleOptions) && lesson.scheduleOptions.length > 0) {
        const result = await db.collection("Lessons").updateOne(
            {
                _id: lessonObjectId,
                space: { $gt: 0 },
                scheduleOptions: {
                    $elemMatch: {
                        id: optionId,
                        space: { $gt: 0 }
                    }
                }
            },
            {
                $inc: {
                    "scheduleOptions.$.space": -1,
                    space: -1
                }
            }
        );

        if (result.matchedCount === 0) {
            return {
                ok: false,
                message: "That timetable option has no spaces left."
            };
        }

        return { ok: true };
    }

    if (optionId !== "default") {
        return {
            ok: false,
            message: "The selected timetable option was not found."
        };
    }

    // Legacy lessons without options only have a total space field.
    const result = await db.collection("Lessons").updateOne(
        {
            _id: lessonObjectId,
            space: { $gt: 0 }
        },
        {
            $inc: { space: -1 }
        }
    );

    if (result.matchedCount === 0) {
        return {
            ok: false,
            message: "That lesson has no spaces left."
        };
    }

    return { ok: true };
}

// Return a reserved space after cancellation, rescheduling, or a failed order.
async function restoreScheduleOption(lessonId, optionId) {
    if (!ObjectId.isValid(lessonId)) {
        return;
    }

    const lessonObjectId = new ObjectId(lessonId);
    const lesson = await db.collection("Lessons").findOne({
        _id: lessonObjectId
    });

    if (!lesson) {
        return;
    }

    // Increment both the specific option and the lesson total.
    if (Array.isArray(lesson.scheduleOptions) && lesson.scheduleOptions.length > 0) {
        await db.collection("Lessons").updateOne(
            {
                _id: lessonObjectId,
                "scheduleOptions.id": optionId
            },
            {
                $inc: {
                    "scheduleOptions.$.space": 1,
                    space: 1
                }
            }
        );

        return;
    }

    await db.collection("Lessons").updateOne(
        { _id: lessonObjectId },
        { $inc: { space: 1 } }
    );
}

// Return all lessons with normalized timetable options, hiding internal capacity fields.
app.get("/lessons", async (req, res) => {
    try {
        // Normalize filter text so searches ignore case and extra whitespace.
        const searchText = String(req.query.search || "").trim().toLowerCase();
        const teacherText = String(req.query.teacher || "").trim().toLowerCase();

        const allLessons = await db.collection("Lessons")
            .find({}, { projection: { capacity: 0, startingEnrolment: 0 } })
            .toArray();

        const lessons = allLessons
            .map(lesson => {
                const scheduleOptions = getScheduleOptions(lesson);
                // Recalculate total space from all options for consistency.
                const totalSpace = scheduleOptions.reduce(
                    (total, option) => total + option.space,
                    0
                );

                return {
                    ...lesson,
                    space: totalSpace,
                    scheduleOptions
                };
            })
            .filter(lesson => {
                const teacherName = [
                    lesson.teacher?.firstName || "",
                    lesson.teacher?.lastName || ""
                ].join(" ").trim().toLowerCase();

                if (teacherText && !teacherName.includes(teacherText)) {
                    return false;
                }

                if (!searchText) {
                    return true;
                }

                // Search across lesson details, teacher name, and timetable sessions.
                const searchableValues = [
                    lesson.topic,
                    lesson.location,
                    lesson.price,
                    lesson.space,
                    lesson.teacher?.firstName,
                    lesson.teacher?.lastName,
                    ...lesson.scheduleOptions.flatMap(option => [
                        option.label,
                        option.space,
                        ...option.sessions.flatMap(session => [
                            session.day,
                            session.startTime,
                            session.endTime
                        ])
                    ])
                ];

                return searchableValues.some(value =>
                    String(value ?? "").toLowerCase().includes(searchText)
                );
            });

        res.json(lessons);
    } catch (error) {
        console.error("Could not get lessons:", error);
        res.status(500).json({ error: "Could not get lessons." });
    }
});

// Validate checkout details, reserve spaces, and save the order.
app.post("/orders", async (req, res) => {
    // Track successful reservations so they can be rolled back if checkout fails.
    const reservedSelections = [];

    try {
        const name = String(req.body.name || "").trim();
        const phone = String(req.body.phone || "").trim();
        const paymentMethod = String(req.body.paymentMethod || "").trim();
        const allowedPaymentMethods = ["card-demo", "google-pay-demo"];
        // Newer clients send lessonSelections; older ones send lessonIDs.
        const usesScheduleOptions = Array.isArray(req.body.lessonSelections);

        let lessonSelections;

        if (usesScheduleOptions) {
            lessonSelections = req.body.lessonSelections.map(selection => ({
                lessonId: String(selection.lessonId || ""),
                optionId: String(selection.optionId || "")
            }));
        } else if (Array.isArray(req.body.lessonIDs)) {
            lessonSelections = req.body.lessonIDs.map(lessonId => ({
                lessonId: String(lessonId),
                optionId: "default"
            }));
        } else {
            lessonSelections = [];
        }

        // Validate required fields.
        if (!name || !phone || lessonSelections.length === 0) {
            return res.status(400).json({
                error: "Name, phone, and at least one lesson are required."
            });
        }

        if (!/^[A-Za-z ]+$/.test(name)) {
            return res.status(400).json({
                error: "Name must contain letters and spaces only."
            });
        }

        if (!/^[0-9]+$/.test(phone)) {
            return res.status(400).json({
                error: "Phone number must contain numbers only."
            });
        }

        // Reject malformed lesson or option IDs before any database updates.
        if (!lessonSelections.every(selection =>
            ObjectId.isValid(selection.lessonId) && selection.optionId
        )) {
            return res.status(400).json({
                error: "One or more lesson or timetable option IDs are invalid."
            });
        }

        if (!allowedPaymentMethods.includes(paymentMethod)) {
            return res.status(400).json({
                error: "Choose a payment method."
            });
        }

        // Reserve each selected timetable; roll back earlier reservations if any fail.
        if (usesScheduleOptions) {
            for (const selection of lessonSelections) {
                const reservation = await reserveScheduleOption(
                    selection.lessonId,
                    selection.optionId
                );

                if (!reservation.ok) {
                    for (const reserved of reservedSelections) {
                        await restoreScheduleOption(
                            reserved.lessonId,
                            reserved.optionId
                        );
                    }

                    return res.status(409).json({
                        error: reservation.message
                    });
                }

                reservedSelections.push(selection);
            }
        }

        const lessonIDs = lessonSelections.map(selection => selection.lessonId);

        // Save the order with both new and legacy lesson ID fields.
        const order = {
            name,
            phone,
            paymentMethod,
            lessonSelections,
            lessonIDs,
            spaces: lessonSelections.length,
            createdAt: new Date()
        };

        // Persist the order only after all spaces are successfully reserved.
        const result = await db.collection("order").insertOne(order);

        res.status(201).json({
            message: "Order saved.",
            orderId: result.insertedId
        });
    } catch (error) {
        // Roll back any reserved spaces if an unexpected error occurs.
        for (const reserved of reservedSelections) {
            try {
                await restoreScheduleOption(
                    reserved.lessonId,
                    reserved.optionId
                );
            } catch (restoreError) {
                console.error("Could not restore a reserved space:", restoreError);
            }
        }

        console.error("Could not save order:", error);
        res.status(500).json({ error: "Could not save the order." });
    }
});

// Find orders by phone and attach matching lesson and timetable details.
app.get("/orders", async (req, res) => {
    const phone = String(req.query.phone || "").trim();

    if (!phone) {
        return res.status(400).json({
            error: "Enter the checkout phone number."
        });
    }

    try {
        const orders = await db.collection("order")
            .find({ phone })
            .sort({ createdAt: -1 })
            .toArray();

        const allSelections = orders.flatMap(order =>
            getSelectionsFromOrder(order)
        );

        // Deduplicate lesson IDs so all details load in one query.
        const lessonObjectIds = [
            ...new Set(allSelections.map(selection => selection.lessonId))
        ]
            .filter(ObjectId.isValid)
            .map(id => new ObjectId(id));

        const lessonDocuments = lessonObjectIds.length > 0
            ? await db.collection("Lessons")
                .find(
                    { _id: { $in: lessonObjectIds } },
                    { projection: { capacity: 0, startingEnrolment: 0 } }
                )
                .toArray()
            : [];

        const lessonsById = new Map(
            lessonDocuments.map(lesson => [String(lesson._id), lesson])
        );

        // Rebuild each order with its selected timetable option and current lesson data.
        const ordersWithLessons = orders.map(order => {
            const selections = getSelectionsFromOrder(order);

            const lessons = selections
                .map(selection => {
                    const lesson = lessonsById.get(selection.lessonId);

                    if (!lesson) {
                        return null;
                    }

                    const options = getScheduleOptions(lesson);
                    const option = options.find(item =>
                        item.id === selection.optionId
                    ) || options[0];

                    if (!option) {
                        return null;
                    }

                    return {
                        ...lesson,
                        _id: String(lesson._id),
                        scheduleOptionId: option.id,
                        scheduleOptionLabel: option.label,
                        space: option.space,
                        sessions: option.sessions
                    };
                })
                .filter(Boolean);

            return {
                _id: String(order._id),
                createdAt: order.createdAt,
                paymentMethod: order.paymentMethod,
                lessons
            };
        });

        res.json(ordersWithLessons);
    } catch (error) {
        console.error("Could not get orders:", error);
        res.status(500).json({ error: "Could not get orders." });
    }
});

// Replace one lesson timetable in an order, checking ownership and availability.
app.put("/orders/:id/reschedule", async (req, res) => {
    const { id } = req.params;
    const phone = String(req.body.phone || "").trim();
    const oldLessonId = String(req.body.oldLessonId || "");
    const newLessonId = String(req.body.newLessonId || "");
    // Accept both the new and legacy field names for option IDs.
    const oldOptionId = String(
        req.body.oldOptionId || req.body.oldScheduleOptionId || ""
    );
    const newOptionId = String(
        req.body.newOptionId || req.body.newScheduleOptionId || ""
    );

    // Validate all IDs before querying the database.
    if (
        !ObjectId.isValid(id)
        || !ObjectId.isValid(oldLessonId)
        || !ObjectId.isValid(newLessonId)
    ) {
        return res.status(400).json({
            error: "Invalid order or lesson ID."
        });
    }

    if (!phone) {
        return res.status(400).json({ error: "Phone number is required." });
    }

    try {
        const orderCollection = db.collection("order");
        // Find the order only if the phone number matches the owner.
        const order = await orderCollection.findOne({
            _id: new ObjectId(id),
            phone
        });

        if (!order) {
            return res.status(404).json({ error: "Order not found." });
        }

        const selections = getSelectionsFromOrder(order);
        // Find the exact lesson and timetable pair being replaced.
        const oldIndex = selections.findIndex(selection =>
            selection.lessonId === oldLessonId
            && (!oldOptionId || selection.optionId === oldOptionId)
        );

        if (oldIndex === -1) {
            return res.status(404).json({
                error: "That lesson is not in this order."
            });
        }

        const newLesson = await db.collection("Lessons").findOne({
            _id: new ObjectId(newLessonId)
        });

        if (!newLesson) {
            return res.status(404).json({ error: "New lesson not found." });
        }

        const newOptions = getScheduleOptions(newLesson);
        const chosenNewOption = newOptionId
            ? newOptions.find(option => option.id === newOptionId)
            : newOptions[0];

        if (!chosenNewOption) {
            return res.status(404).json({
                error: "Choose an available timetable option."
            });
        }

        const oldSelection = selections[oldIndex];

        // Reject rescheduling to the exact same lesson and option.
        if (
            oldSelection.lessonId === newLessonId
            && oldSelection.optionId === chosenNewOption.id
        ) {
            return res.status(400).json({
                error: "Choose a different timetable option."
            });
        }

        // Reserve the new timetable before releasing the old one.
        const reservation = await reserveScheduleOption(
            newLessonId,
            chosenNewOption.id
        );

        if (!reservation.ok) {
            return res.status(409).json({ error: reservation.message });
        }

        const updatedSelections = [...selections];
        updatedSelections[oldIndex] = {
            lessonId: newLessonId,
            optionId: chosenNewOption.id
        };

        const updatedLessonIDs = updatedSelections.map(
            selection => selection.lessonId
        );

        // Update the order only if it still exists for this phone number.
        const updateResult = await orderCollection.updateOne(
            { _id: order._id, phone },
            {
                $set: {
                    lessonSelections: updatedSelections,
                    lessonIDs: updatedLessonIDs,
                    updatedAt: new Date()
                }
            }
        );

        if (updateResult.matchedCount === 0) {
            // If the order changed, release the newly reserved space.
            await restoreScheduleOption(newLessonId, chosenNewOption.id);

            return res.status(409).json({
                error: "The order changed. Please try again."
            });
        }

        // Return the space from the old timetable after a successful update.
        await restoreScheduleOption(
            oldSelection.lessonId,
            oldSelection.optionId
        );

        res.json({ message: "Order rescheduled successfully." });
    } catch (error) {
        console.error("Could not reschedule order:", error);
        res.status(500).json({
            error: "Could not reschedule the order."
        });
    }
});

// Delete a phone-verified order and return all booked spaces to their timetables.
app.delete("/orders/:id", async (req, res) => {
    const { id } = req.params;
    const phone = String(req.body.phone || "").trim();

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid order ID." });
    }

    if (!phone) {
        return res.status(400).json({ error: "Phone number is required." });
    }

    try {
        const orderCollection = db.collection("order");
        // Only allow deletion if the phone number matches the order owner.
        const order = await orderCollection.findOne({
            _id: new ObjectId(id),
            phone
        });

        if (!order) {
            return res.status(404).json({ error: "Order not found." });
        }

        await orderCollection.deleteOne({ _id: order._id });

        // Restore a space for every timetable selection in the cancelled order.
        for (const selection of getSelectionsFromOrder(order)) {
            await restoreScheduleOption(
                selection.lessonId,
                selection.optionId
            );
        }

        res.json({
            message: "Order cancelled and timetable spaces restored."
        });
    } catch (error) {
        console.error("Could not cancel order:", error);
        res.status(500).json({ error: "Could not cancel the order." });
    }
});

// Apply validated lesson edits, including total or option-specific space changes.
app.put("/lessons/:id", async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid lesson ID." });
    }

    if (
        !req.body
        || typeof req.body !== "object"
        || Array.isArray(req.body)
    ) {
        return res.status(400).json({ error: "Lesson updates must be an object." });
    }

    // Copy the body so reserved MongoDB keys can be rejected before updating.
    const updates = { ...req.body };
    // scheduleOptionId indicates an option-specific update and is not saved directly.
    const scheduleOptionId = String(updates.scheduleOptionId || "");
    delete updates.scheduleOptionId;

    // Reject MongoDB reserved keys and field names containing dots.
    const invalidKey = Object.keys(updates).some(key =>
        key === "_id" || key.startsWith("$") || key.includes(".")
    );

    if (invalidKey) {
        return res.status(400).json({
            error: "One or more lesson field names are invalid."
        });
    }

    if (Object.keys(updates).length === 0) {
        return res.status(400).json({
            error: "No lesson fields were provided."
        });
    }

    try {
        const lessonCollection = db.collection("Lessons");
        const lessonObjectId = new ObjectId(id);
        const lesson = await lessonCollection.findOne({
            _id: lessonObjectId
        });

        if (!lesson) {
            return res.status(404).json({ error: "Lesson not found." });
        }

        // Handle an update to a single timetable option's space.
        if (scheduleOptionId) {
            if (
                Object.keys(updates).length !== 1
                || !Object.prototype.hasOwnProperty.call(updates, "space")
            ) {
                return res.status(400).json({
                    error: "A timetable option update can only change its spaces."
                });
            }

            const space = Number(updates.space);

            if (!Number.isInteger(space) || space < 0) {
                return res.status(400).json({
                    error: "Space must be a non-negative whole number."
                });
            }

            if (
                Array.isArray(lesson.scheduleOptions)
                && lesson.scheduleOptions.length > 0
            ) {
                const option = lesson.scheduleOptions.find(
                    item => String(item.id) === scheduleOptionId
                );

                if (!option) {
                    return res.status(404).json({
                        error: "Timetable option not found."
                    });
                }

                // Apply only the difference so the lesson total stays in sync.
                const difference = space - Number(option.space || 0);

                await lessonCollection.updateOne(
                    {
                        _id: lessonObjectId,
                        "scheduleOptions.id": scheduleOptionId
                    },
                    {
                        $set: { "scheduleOptions.$.space": space },
                        $inc: { space: difference }
                    }
                );
            } else if (scheduleOptionId === "default") {
                // Legacy lessons use a single default option stored as total space.
                await lessonCollection.updateOne(
                    { _id: lessonObjectId },
                    { $set: { space } }
                );
            } else {
                return res.status(404).json({
                    error: "Timetable option not found."
                });
            }

            return res.json({ message: "Lesson spaces updated." });
        }

        // When updating total space, redistribute it across options if they exist.
        if (Object.prototype.hasOwnProperty.call(updates, "space")) {
            const space = Number(updates.space);

            if (!Number.isInteger(space) || space < 0) {
                return res.status(400).json({
                    error: "Space must be a non-negative whole number."
                });
            }

            updates.space = space;

            if (
                Array.isArray(lesson.scheduleOptions)
                && lesson.scheduleOptions.length > 0
                && !Object.prototype.hasOwnProperty.call(updates, "scheduleOptions")
            ) {
                updates.scheduleOptions = distributeSpaces(
                    space,
                    lesson.scheduleOptions
                );
            }
        }

        // Validate and normalize timetable options before saving their combined total.
        if (Object.prototype.hasOwnProperty.call(updates, "scheduleOptions")) {
            if (
                !Array.isArray(updates.scheduleOptions)
                || updates.scheduleOptions.length === 0
            ) {
                return res.status(400).json({
                    error: "A lesson must have at least one timetable option."
                });
            }

            updates.scheduleOptions = updates.scheduleOptions.map(
                (option, index) => {
                    const optionSpace = Number(option.space);

                    if (!Number.isInteger(optionSpace) || optionSpace < 0) {
                        throw new Error(
                            `Timetable option ${index + 1} has an invalid space value.`
                        );
                    }

                    return {
                        ...option,
                        id: String(option.id || `option-${index + 1}`),
                        label: String(option.label || `Option ${index + 1}`),
                        space: optionSpace,
                        sessions: Array.isArray(option.sessions)
                            ? option.sessions
                            : []
                    };
                }
            );

            // Keep the lesson total equal to the sum of all option spaces.
            updates.space = updates.scheduleOptions.reduce(
                (total, option) => total + option.space,
                0
            );
        }

        const result = await lessonCollection.updateOne(
            { _id: lessonObjectId },
            { $set: updates }
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ error: "Lesson not found." });
        }

        res.json({ message: "Lesson updated." });
    } catch (error) {
        console.error("Could not update lesson:", error);
        res.status(400).json({
            error: error.message || "Could not update the lesson."
        });
    }
});

// Report saved enrolment plus the number of matching selections in active orders.
app.get("/enrolment/:lessonid", async (req, res) => {
    const lessonId = req.params.lessonid;

    if (!ObjectId.isValid(lessonId)) {
        return res.status(400).json({ error: "Invalid lesson ID." });
    }

    try {
        const lesson = await db.collection("Lessons").findOne(
            { _id: new ObjectId(lessonId) },
            { projection: { enrolment: 1 } }
        );

        if (!lesson) {
            return res.status(404).json({ error: "Lesson not found." });
        }

        const orders = await db.collection("order").find({}).toArray();

        // Count how many purchased timetable selections belong to this lesson.
        const purchasedSlots = orders.reduce((total, order) => {
            const selections = getSelectionsFromOrder(order);

            return total + selections.filter(
                selection => selection.lessonId === lessonId
            ).length;
        }, 0);

        const enrolmentCount = Math.max(0, Number(lesson.enrolment) || 0);

        res.json({
            lessonId,
            enrolment: enrolmentCount + purchasedSlots
        });
    } catch (error) {
        console.error("Could not get enrolment:", error);
        res.status(500).json({ error: "Could not get enrolment." });
    }
});

// Return only notifications belonging to the submitted phone number.
app.get("/notifications", async (req, res) => {
    const phone = String(req.query.phone || "").trim();

    if (!phone) {
        return res.status(400).json({ error: "Phone number is required." });
    }

    try {
        const notifications = await db.collection("notifications")
            .find({ phone })
            .sort({ createdAt: -1 })
            .toArray();

        res.json(notifications);
    } catch (error) {
        console.error("Could not get notifications:", error);
        res.status(500).json({ error: "Could not get notifications." });
    }
});

// Save a new unread notification with a creation timestamp.
app.post("/notifications", async (req, res) => {
    const phone = String(req.body.phone || "").trim();
    const message = String(req.body.message || "").trim();

    if (!phone || !message) {
        return res.status(400).json({
            error: "Phone number and message are required."
        });
    }

    try {
        const notification = {
            phone,
            message,
            read: false,
            createdAt: new Date()
        };

        const result = await db.collection("notifications")
            .insertOne(notification);

        res.status(201).json({
            ...notification,
            _id: result.insertedId
        });
    } catch (error) {
        console.error("Could not save notification:", error);
        res.status(500).json({
            error: "Could not save the notification."
        });
    }
});

// Mark all unread notifications for one phone number as read.
app.patch("/notifications/read-all", async (req, res) => {
    const phone = String(req.body.phone || "").trim();

    if (!phone) {
        return res.status(400).json({ error: "Phone number is required." });
    }

    try {
        await db.collection("notifications").updateMany(
            { phone, read: false },
            { $set: { read: true } }
        );

        res.json({ message: "All notifications marked as read." });
    } catch (error) {
        console.error("Could not mark notifications as read:", error);
        res.status(500).json({
            error: "Could not update notifications."
        });
    }
});

// Mark one notification as read only if both its ID and phone number match.
app.patch("/notifications/:id/read", async (req, res) => {
    const phone = String(req.body.phone || "").trim();
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid notification ID." });
    }

    if (!phone) {
        return res.status(400).json({ error: "Phone number is required." });
    }

    try {
        const result = await db.collection("notifications").updateOne(
            { _id: new ObjectId(id), phone },
            { $set: { read: true } }
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ error: "Notification not found." });
        }

        res.json({ message: "Notification marked as read." });
    } catch (error) {
        console.error("Could not mark notification as read:", error);
        res.status(500).json({
            error: "Could not update the notification."
        });
    }
});

// Delete one notification only when it belongs to the supplied phone number.
app.delete("/notifications/:id", async (req, res) => {
    const phone = String(req.body.phone || "").trim();
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid notification ID." });
    }

    if (!phone) {
        return res.status(400).json({ error: "Phone number is required." });
    }

    try {
        const result = await db.collection("notifications").deleteOne({
            _id: new ObjectId(id),
            phone
        });

        if (result.deletedCount === 0) {
            return res.status(404).json({ error: "Notification not found." });
        }

        res.json({ message: "Notification deleted." });
    } catch (error) {
        console.error("Could not delete notification:", error);
        res.status(500).json({
            error: "Could not delete the notification."
        });
    }
});

// Clear all notifications for one phone number without affecting other customers.
app.delete("/notifications", async (req, res) => {
    const phone = String(req.body.phone || "").trim();

    if (!phone) {
        return res.status(400).json({ error: "Phone number is required." });
    }

    try {
        await db.collection("notifications").deleteMany({ phone });
        res.json({ message: "Notifications cleared." });
    } catch (error) {
        console.error("Could not clear notifications:", error);
        res.status(500).json({
            error: "Could not clear notifications."
        });
    }
});

// Connect to MongoDB first, then start the server so requests are not accepted early.
async function startServer() {
    try {
        await client.connect();
        db = client.db(dbName);

        console.log("Connected to MongoDB Atlas");

        app.listen(port, () => {
            console.log(`Server running on port ${port}`);
        });
    } catch (error) {
        console.error("MongoDB connection failed:", error.message);
        process.exit(1);
    }
}

startServer();