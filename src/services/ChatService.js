const { Sequelize, Op, QueryTypes } = require("sequelize");
const { dbConnection } = require("../config/DatabaseConfig");
const { fileManager } = require("../utils/filemanager");

/**
 * Sync Database Tables
 */
async function syncDatabase() {
    if (!dbConnection.sequelize) return;
    await dbConnection.sequelize?.sync({ alter: true });
}

/**
 * Configuration Provider (Global Storage)
 */
const configurationProvider = {
    configurationDetails: {
        syncDatabase: null,
        models: null,
        sequelize: null,

        /** Services */
        getAllUsers: null,
        getGroups: null,
        getGroupManageUsers: null,
        assignGroupMembers: null,
        createGroup: null,
        updateGroup: null,
        getUserInfo: null,
        userModel: null
    },

    setConfig(config) {
        this.configurationDetails = {
            ...this.configurationDetails,
            ...config
        };
    },

    getConfig() {
        return this.configurationDetails;
    }
};

/**
 * Main Service Class
 */
class Service {
    constructor() {
        this.dbconfig = {
            host: null,
            username: null,
            password: null,
            database: null,
            port: 5432,
            dialect: null,
        };

        this.userModel = {
            name: null,
            columns: {
                id: null,
                username: null,
                email: null,
                phoneNumber: null
            },
        };
    }

    /**
     * Helper: Get the correct quote character for identifiers based on dialect
     */
    _getQuoteChar() {
        return this.dbconfig.dialect === 'mysql' ? '`' : '"';
    }

    /**
     * Helper: Get the correct LIKE operator (case‑insensitive)
     */
    _getLikeOperator() {
        return this.dbconfig.dialect === 'mysql' ? 'LIKE' : 'ILIKE';
    }

    /**
     * Helper: Build a case‑insensitive LIKE condition for a column (positional placeholder)
     */
    _buildLikeCondition(column) {
        const quote = this._getQuoteChar();
        const likeOp = this._getLikeOperator();
        if (this.dbconfig.dialect === 'mysql') {
            return `LOWER(${quote}${column}${quote}) ${likeOp} LOWER(?)`;
        } else {
            return `${quote}${column}${quote} ${likeOp} ?`;
        }
    }

    /**
     * Validate Config (Strong Validation)
     */
    validateConfig() {
        const requiredDbFields = ["host", "username", "password", "database", "dialect"];

        for (const field of requiredDbFields) {
            if (!this.dbconfig[field]) {
                throw new Error(`Database Config Missing: '${field}'`);
            }
        }

        const modelRequired = ["name", "columns"];
        for (const field of modelRequired) {
            if (!this.userModel[field]) {
                throw new Error(`UserModel Missing: '${field}'`);
            }
        }
        const requiredColumns = ["id", "username", "email"];
        for (const col of requiredColumns) {
            if (!this.userModel.columns[col]) {
                throw new Error(`UserModel Missing column: '${col}'`);
            }

            if (
                col === "id" &&
                (!this.userModel.columns[col].columns ||
                    this.userModel.columns[col].columns.length === 0)
            ) {
                throw new Error(`UserModel 'id' must contain column list`);
            }
        }

        return true;
    };

    /**
     * Validate that all userModel columns exist in actual DB table
     */
    async dbValidation() {
        const { sequelize } = dbConnection;
        if (!sequelize) {
            throw new Error("Sequelize instance not initialized");
        }

        const tableName = this.userModel.name;
        const modelColumns = this.userModel.columns;

        // Use positional placeholder for MySQL/PostgreSQL compatibility
        const query = `
        SELECT column_name as "column_name"
        FROM information_schema.columns
        WHERE table_name = ?
    `;

        const dbCols = await sequelize.query(query, {
            type: QueryTypes.SELECT,
            replacements: [tableName]
        });

        const existingColumns = dbCols.map(c => c.column_name);

        const requiredColumns = [];
        Object.values(modelColumns).forEach(colObj => {
            if (Array.isArray(colObj.columns)) {
                requiredColumns.push(...colObj.columns);
            }
        });

        const missing = requiredColumns.filter(col => !existingColumns.includes(col));

        if (missing.length > 0) {
            throw new Error(
                `❌ UserModel Validation Failed. Missing columns in table '${tableName}': ${missing.join(", ")}`
            );
        }

        console.log(`✔ DB Validation Passed for table '${tableName}'`);
        return true;
    }

    /**
     * ⚡ INIT FUNCTION (MAIN ENTRYPOINT)
     */
    async init({ dbconfig, userModel }) {
        try {
            await fileManager?.buildStorageEnv();
            this.dbconfig = { ...this.dbconfig, ...dbconfig };
            this.userModel = { ...this.userModel, ...userModel };
            this.validateConfig();
            dbConnection.dbHandleConnection(this.dbconfig);
            await this.dbValidation();
            await syncDatabase();

            // Get dialect-specific helpers
            const quote = this._getQuoteChar();

            /***************************************************************************
             * SERVICES
             **************************************************************************/

            /**
             * GET ALL USERS
             * Fully positional placeholders, dialect‑aware LIKE
             */
            const getAllUsers = async ({
                currentPage = 1,
                totalRecords = 10,
                search = "",
                moduleValue = 0,
                userId = null
            }) => {
                try {
                    const { sequelize, models } = configurationProvider.getConfig();

                    const tableName = this.userModel.name;
                    const columns = this.userModel.columns;
                    const idColumn = columns.id.columns[0];

                    currentPage = Number(currentPage);
                    totalRecords = Number(totalRecords);
                    const offset = (currentPage - 1) * totalRecords;
                    const limit = totalRecords;

                    // Build WHERE clauses and replacements array (positional only)
                    let whereConditions = [];
                    let replacements = [];

                    // 1. Search filter (case‑insensitive across all non‑id columns)
                    if (search) {
                        const searchPattern = `%${search}%`;
                        const searchParts = [];
                        Object.keys(columns).forEach(key => {
                            (columns[key].columns || []).forEach(col => {
                                if (col !== "id") {
                                    searchParts.push(this._buildLikeCondition(col));
                                    replacements.push(searchPattern);
                                }
                            });
                        });
                        if (searchParts.length) {
                            whereConditions.push(`(${searchParts.join(" OR ")})`);
                        }
                    }

                    // 2. Exclude current user
                    if (userId) {
                        whereConditions.push(`${quote}${idColumn}${quote} != ?`);
                        replacements.push(Number(userId));
                    }

                    // 3. Module = 1 : only users that have chatted with current user
                    let chatUserIds = [];
                    if (Number(moduleValue) === 1) {
                        const messageModel = models.message;

                        const chatUsers = await messageModel.findAll({
                            where: {
                                [Op.or]: [
                                    { fromUserId: userId },
                                    { toUserId: userId }
                                ],
                                messageType: "text"
                            },
                            attributes: [
                                [
                                    Sequelize.literal(`
                                        DISTINCT CASE
                                            WHEN fromUserId = ${Number(userId)} THEN toUserId
                                            ELSE fromUserId
                                        END
                                    `),
                                    "userId"
                                ]
                            ],
                            raw: true
                        });

                        chatUserIds = chatUsers
                            .map(u => u.userId)
                            .filter(id => id && id !== Number(userId));

                        if (chatUserIds.length === 0) {
                            return {
                                status: "success",
                                currentPage,
                                totalPages: 0,
                                totalRecords: 0,
                                limit: totalRecords,
                                data: []
                            };
                        }

                        const inPlaceholders = chatUserIds.map(() => '?').join(',');
                        whereConditions.push(`${quote}${idColumn}${quote} IN (${inPlaceholders})`);
                        replacements.push(...chatUserIds);
                    }

                    const whereSQL = whereConditions.length ? `WHERE ${whereConditions.join(" AND ")}` : "";

                    // COUNT query
                    const countQuery = `
                        SELECT COUNT(*) AS count
                        FROM ${quote}${tableName}${quote}
                        ${whereSQL}
                    `;
                    const [{ count }] = await sequelize.query(countQuery, {
                        type: QueryTypes.SELECT,
                        replacements: replacements
                    });

                    const totalPages = Math.ceil(count / totalRecords);
                    if (totalPages === 0 || count === 0) {
                        return {
                            status: "success",
                            currentPage,
                            totalPages: 0,
                            totalRecords: 0,
                            limit: totalRecords,
                            data: []
                        };
                    }

                    // Build SELECT columns
                    const dbColumns = [];
                    Object.values(columns).forEach(colObj => {
                        colObj.columns.forEach(col => {
                            if (!dbColumns.includes(col)) dbColumns.push(col);
                        });
                    });
                    const selectCols = dbColumns.map(c => `${quote}${c}${quote}`).join(", ");

                    // Data query with MySQL‑safe LIMIT / OFFSET
                    const usersQuery = `
                        SELECT ${selectCols}
                        FROM ${quote}${tableName}${quote}
                        ${whereSQL}
                        ORDER BY ${quote}${idColumn}${quote} DESC
                        LIMIT ? OFFSET ?
                    `;
                    const dataReplacements = [...replacements, limit, offset];
                    const users = await sequelize.query(usersQuery, {
                        type: QueryTypes.SELECT,
                        replacements: dataReplacements
                    });

                    // Map to configured fields (concatenate multi‑column fields)
                    const mapped = users.map(row => {
                        const obj = {};
                        Object.keys(columns).forEach(key => {
                            const vals = (columns[key].columns || [])
                                .map(c => row[c])
                                .filter(Boolean);
                            obj[key] = vals.join(" ") || null;
                        });
                        return obj;
                    });

                    // Add last message data for chat module
                    if (Number(moduleValue) === 1 && mapped.length > 0) {
                        const userIds = users.map(u => u[idColumn]);
                        const lastMessages = await models.message.findAll({
                            where: {
                                [Op.or]: userIds.flatMap(targetId => [
                                    { fromUserId: userId, toUserId: targetId },
                                    { fromUserId: targetId, toUserId: userId }
                                ]),
                                messageType: "text"
                            },
                            order: [['createdAt', 'DESC']],
                            raw: true
                        });
                        const lastMsgMap = new Map();
                        for (const msg of lastMessages) {
                            const otherId = msg.fromUserId == userId ? msg.toUserId : msg.fromUserId;
                            if (!lastMsgMap.has(otherId)) {
                                lastMsgMap.set(otherId, msg);
                            }
                        }
                        for (let i = 0; i < mapped.length; i++) {
                            const targetId = users[i][idColumn];
                            const lastMsg = lastMsgMap.get(targetId);
                            if (lastMsg) {
                                mapped[i].messageId = lastMsg.id;
                                mapped[i].lastMessage = lastMsg.messageText;
                                mapped[i].lastMessageAt = lastMsg.createdAt;
                                mapped[i].messageExists = true;
                            } else {
                                mapped[i].messageExists = false;
                            }
                        }
                        mapped.sort((a, b) => {
                            const timeA = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
                            const timeB = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
                            return timeB - timeA;
                        });
                    }

                    return {
                        status: "success",
                        currentPage,
                        totalPages,
                        totalRecords: count,
                        limit: totalRecords,
                        data: mapped
                    };

                } catch (error) {
                    console.error(error);
                    return { status: "error", message: error.message };
                }
            };

            /**
             * GET GROUPS – dialect‑aware search (no Op.iLike, no schema prefix, numeric limits)
             */
            const getGroups = async ({ search = "", page = 1, limit = 10, userId = null }) => {
                try {
                    const { models, sequelize, userModel } = configurationProvider.getConfig();

                    const group = models.group;
                    const GroupMember = models.GroupMember;

                    // Ensure numeric pagination
                    page = Number(page);
                    limit = Number(limit);
                    const offset = (page - 1) * limit;

                    const where = {};

                    if (search.trim() !== "") {
                        if (this.dbconfig.dialect === 'mysql') {
                            where.name = Sequelize.where(Sequelize.fn('LOWER', Sequelize.col('name')), 'LIKE', `%${search.toLowerCase()}%`);
                        } else {
                            where.name = { [Op.iLike]: `%${search.trim()}%` };
                        }
                    }

                    if (userId) {
                        const userGroups = await GroupMember.findAll({
                            where: { userId: Number(userId) },
                            attributes: ["groupId"],
                            raw: true
                        });
                        where.id = { [Op.in]: userGroups.map(g => g.groupId) };
                    }

                    const { rows, count } = await group.findAndCountAll({
                        where,
                        order: [["createdAt", "DESC"]],
                        offset: offset,
                        limit: limit
                    });

                    const createdByUserIds = [...new Set(rows.map(row => row.createdBy).filter(id => id))];
                    let createdByUserMap = {};
                    if (createdByUserIds.length > 0) {
                        const quote = this._getQuoteChar();
                        const tableName = userModel.name;
                        const columns = userModel.columns;
                        const idColumn = columns.id.columns[0];
                        const dbColumns = [];
                        Object.values(columns).forEach(colObj => {
                            colObj.columns.forEach(col => {
                                if (!dbColumns.includes(col)) dbColumns.push(col);
                            });
                        });
                        const selectCols = dbColumns.map(c => `${quote}${c}${quote}`).join(", ");
                        const usersQuery = `
                            SELECT ${selectCols}
                            FROM ${quote}${tableName}${quote}
                            WHERE ${quote}${idColumn}${quote} IN (${createdByUserIds.map(() => '?').join(',')})
                        `;
                        const users = await sequelize.query(usersQuery, {
                            type: QueryTypes.SELECT,
                            replacements: createdByUserIds
                        });
                        createdByUserMap = users.reduce((map, row) => {
                            const obj = {};
                            Object.keys(columns).forEach(key => {
                                const vals = (columns[key].columns || [])
                                    .map(c => row[c])
                                    .filter(Boolean);
                                obj[key] = vals.join(" ") || null;
                            });
                            const uid = row[columns.id.columns[0]];
                            map[uid] = obj;
                            return map;
                        }, {});
                    }

                    const groupsWithCreator = rows.map(groupItem => {
                        const groupData = groupItem.toJSON();
                        const createdByUser = createdByUserMap[groupData.createdBy] || null;
                        return {
                            ...groupData,
                            createdByUser: createdByUser ? {
                                id: createdByUser.id,
                                name: createdByUser.username || createdByUser.name || "Unknown User"
                            } : null
                        };
                    });

                    return {
                        status: "success",
                        data: groupsWithCreator,
                        pagination: {
                            currentPage: page,
                            totalPages: Math.ceil(count / limit),
                            totalRecords: count,
                            limit: limit
                        }
                    };

                } catch (error) {
                    console.error("Error in getGroups:", error);
                    return { status: "error", message: error.message };
                }
            };

            /**
             * GET GROUP MANAGE USERS – fixed positional placeholders & LIKE
             */
            const getGroupManageUsers = async ({ groupId, assigned = 0, search = "", page = 1, limit = 10, userId = 0 }) => {
                try {
                    const { sequelize, models } = configurationProvider.getConfig();

                    const tableName = this.userModel.name;
                    const columns = this.userModel.columns;
                    const idColumn = columns.id.columns[0];
                    const quote = this._getQuoteChar();

                    const group = await models.group.findOne({ where: { id: Number(groupId) } });
                    if (!group) {
                        return { status: "error", message: "Group not found" };
                    }

                    const groupMembers = await models.GroupMember.findAll({
                        where: { groupId: Number(groupId), userId: { [Op.not]: userId } },
                        attributes: ["userId"],
                        raw: true
                    });
                    let groupMemberIds = groupMembers.map(m => m.userId);

                    let whereConditions = [];
                    let replacements = [];

                    // Search filter (case‑insensitive)
                    if (search) {
                        const searchPattern = `%${search}%`;
                        const searchParts = [];
                        Object.keys(columns).forEach(key => {
                            (columns[key].columns || []).forEach(col => {
                                if (col !== "id") {
                                    searchParts.push(this._buildLikeCondition(col));
                                    replacements.push(searchPattern);
                                }
                            });
                        });
                        if (searchParts.length) {
                            whereConditions.push(`(${searchParts.join(" OR ")})`);
                        }
                    }

                    // Assigned / unassigned filter
                    if (Number(assigned) === 0) {
                        if (groupMemberIds.length === 0) {
                            return { status: "success", data: [], pagination: { currentPage: Number(page), totalPages: 0, totalRecords: 0, limit: Number(limit) } };
                        }
                        const inPlaceholders = groupMemberIds.map(() => '?').join(',');
                        whereConditions.push(`${quote}${idColumn}${quote} IN (${inPlaceholders})`);
                        replacements.push(...groupMemberIds);
                    } else {
                        if (groupMemberIds.length > 0) {
                            const notInPlaceholders = groupMemberIds.map(() => '?').join(',');
                            whereConditions.push(`${quote}${idColumn}${quote} NOT IN (${notInPlaceholders})`);
                            replacements.push(...groupMemberIds);
                        }
                    }
                    whereConditions.push(`${quote}${idColumn}${quote} != ?`);
                    replacements.push(Number(userId));

                    const whereSQL = `WHERE ${whereConditions.join(" AND ")}`;

                    // Ensure numeric pagination
                    page = Number(page);
                    limit = Number(limit);
                    const offset = (page - 1) * limit;

                    // Count query
                    const countQuery = `
                        SELECT COUNT(*) AS count
                        FROM ${quote}${tableName}${quote}
                        ${whereSQL}
                    `;
                    const [{ count }] = await sequelize.query(countQuery, {
                        type: QueryTypes.SELECT,
                        replacements: replacements
                    });

                    const totalPages = Math.ceil(count / limit);

                    // Select columns
                    const dbColumns = [];
                    Object.values(columns).forEach(colObj => {
                        colObj.columns.forEach(col => {
                            if (!dbColumns.includes(col)) dbColumns.push(col);
                        });
                    });
                    const selectCols = dbColumns.map(c => `${quote}${c}${quote}`).join(", ");

                    const usersQuery = `
                        SELECT ${selectCols}
                        FROM ${quote}${tableName}${quote}
                        ${whereSQL}
                        ORDER BY ${quote}${idColumn}${quote} DESC
                        LIMIT ? OFFSET ?
                    `;
                    const usersReplacements = [...replacements, limit, offset];
                    const users = await sequelize.query(usersQuery, {
                        type: QueryTypes.SELECT,
                        replacements: usersReplacements
                    });

                    const mapped = users.map(row => {
                        const obj = {};
                        Object.keys(columns).forEach(key => {
                            const vals = (columns[key].columns || [])
                                .map(c => row[c])
                                .filter(Boolean);
                            obj[key] = vals.join(" ") || null;
                        });
                        obj.isAssigned = Number(assigned) === 0;
                        return obj;
                    });

                    return {
                        status: "success",
                        data: mapped,
                        pagination: { currentPage: page, totalPages, totalRecords: count, limit: limit },
                        groupInfo: { id: group.id, name: group.name, totalMembers: groupMemberIds.length }
                    };

                } catch (error) {
                    console.error("Error in getGroupManageUsers:", error);
                    return { status: "error", message: error.message };
                }
            };

            /**
             * CREATE GROUP
             */
            const createGroup = async ({ name, groupUsers = [], createdBy }) => {
                try {
                    const { models } = configurationProvider.getConfig();
                    if (!name) return { status: "error", message: "Group name required" };
                    const exists = await models.group.findOne({ where: { name } });
                    if (exists) return { status: "error", message: "Group name already exists" };
                    const group = await models.group.create({ name, createdBy });
                    await models.GroupMember.create({ groupId: group.id, userId: createdBy });
                    for (const id of groupUsers) {
                        await models.GroupMember.create({ groupId: group.id, userId: id });
                    }
                    return { status: "success", message: "Group created", group: { id: group.id, name: group.name } };
                } catch (error) {
                    return { status: "error", message: error };
                }
            };

            /**
             * UPDATE GROUP
             */
            const updateGroup = async ({ groupId, name, groupUsers = [] }) => {
                try {
                    const { models } = configurationProvider.getConfig();
                    const group = await models.group.findOne({ where: { id: groupId } });
                    if (!group) return { status: "error", message: "Group not found" };
                    if (name) {
                        const duplicate = await models.group.findOne({ where: { name, id: { [Op.ne]: groupId } } });
                        if (duplicate) return { status: "error", message: "Group name already exists" };
                    }
                    await models.group.update({ name }, { where: { id: groupId } });
                    const existing = await models.GroupMember.findAll({ where: { groupId }, attributes: ["userId"], raw: true });
                    const existingIds = existing.map(u => u.userId);
                    groupUsers = groupUsers.map(Number);
                    const toAdd = groupUsers.filter(id => !existingIds.includes(id));
                    const toRemove = existingIds.filter(id => !groupUsers.includes(id));
                    for (const id of toAdd) {
                        await models.GroupMember.create({ groupId, userId: id });
                    }
                    if (toRemove.length) {
                        await models.GroupMember.destroy({ where: { groupId, userId: { [Op.in]: toRemove } } });
                    }
                    return { status: "success", message: "Group updated" };
                } catch (error) {
                    return { status: "error", message: error };
                }
            };

            /**
             * ASSIGN GROUP MEMBERS
             */
            const assignGroupMembers = async ({ groupId, unlinkAssigned, notAssigned, groupName }) => {
                const transaction = await configurationProvider.getConfig()?.sequelize?.transaction();
                try {
                    const { models } = configurationProvider.getConfig();
                    if (groupName) {
                        await models.group.update({ name: groupName }, { where: { id: groupId }, transaction });
                    }
                    const groupExists = await models.group.count({ where: { id: groupId }, transaction });
                    if (!groupExists) {
                        await transaction.rollback();
                        return { status: "error", message: "Group does not exist!" };
                    }
                    if (Array.isArray(unlinkAssigned) && unlinkAssigned.length) {
                        await models.GroupMember.destroy({ where: { groupId, userId: { [Op.in]: unlinkAssigned } }, transaction });
                    }
                    if (Array.isArray(notAssigned) && notAssigned.length) {
                        const existingAssignments = await models.GroupMember.findAll({
                            where: { groupId, userId: { [Op.in]: notAssigned } },
                            attributes: ["userId"],
                            transaction
                        });
                        const existingUserIds = existingAssignments.map(item => item.userId);
                        const newAssignments = notAssigned.filter(id => !existingUserIds.includes(id)).map(userId => ({ groupId, userId }));
                        if (newAssignments.length) {
                            await models.GroupMember.bulkCreate(newAssignments, { transaction });
                        }
                    }
                    await transaction.commit();
                    return { status: "success", message: "Group details updated successfully!" };
                } catch (error) {
                    await transaction.rollback();
                    return { status: "error", message: error };
                }
            };

            /**
             * GET USER INFO (dialect‑aware)
             */
            const getUserInfo = async (userId) => {
                try {
                    const { sequelize } = configurationProvider.getConfig();
                    if (!sequelize) return null;

                    const tableName = this.userModel.name;
                    const columns = this.userModel.columns;
                    const idColumn = columns.id.columns[0];
                    const usernameCols = columns.username.columns;
                    const quote = this._getQuoteChar();

                    let usernameExpr;
                    if (this.dbconfig.dialect === 'mysql') {
                        usernameExpr = `CONCAT(${usernameCols.map(c => `${quote}${c}${quote}`).join(", ' ', ")})`;
                    } else {
                        usernameExpr = usernameCols.map(c => `${quote}${c}${quote}`).join(" || ' ' || ");
                    }

                    const query = `
                        SELECT ${quote}${idColumn}${quote} as id,
                               ${usernameExpr} AS username
                        FROM ${quote}${tableName}${quote}
                        WHERE ${quote}${idColumn}${quote} = ?
                        LIMIT 1
                    `;
                    const [user] = await sequelize.query(query, {
                        replacements: [userId],
                        type: QueryTypes.SELECT
                    });
                    return user || null;
                } catch (error) {
                    console.error("getUserInfo error:", error);
                    return null;
                }
            };

            /**
             * Register Everything
             */
            configurationProvider.setConfig({
                syncDatabase,
                models: dbConnection.models,
                sequelize: dbConnection.sequelize,
                getAllUsers,
                getGroups,
                getGroupManageUsers,
                assignGroupMembers,
                createGroup,
                updateGroup,
                getUserInfo,
                userModel: this.userModel
            });

            return configurationProvider.getConfig();

        } catch (error) {
            console.error("❌ Service Initialization Failed:", error);
            throw error;
        }
    }
}

module.exports = { Service, configurationProvider };