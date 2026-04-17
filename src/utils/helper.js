const { configurationProvider } = require('../services/ChatService');
// Duplicate the helper functions from the original file
function getUserMessagesMaster() {
    let { models } = configurationProvider?.getConfig?.();
    const message = models?.message;
    return message;
};

async function getUserInfo(userId) {
    try {
        const { sequelize, userModel } = configurationProvider.getConfig();
        if (!sequelize || !userModel) return null;

        const dialect = sequelize.getDialect();
        const quote = dialect === 'mysql' ? '`' : '"';
        const tableName = userModel.name;
        const idColumn = userModel.columns.id.columns[0];
        const usernameCols = userModel.columns.username.columns;

        let usernameExpr;
        if (dialect === 'mysql') {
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
            type: sequelize.QueryTypes.SELECT
        });
        return user || null;
    } catch (error) {
        console.error("getUserInfo error:", error);
        return null;
    }
}

async function getGroupMembers() {
    return [];
}

module.exports = {
    getUserInfo,
    getUserMessagesMaster,
    getGroupMembers
};