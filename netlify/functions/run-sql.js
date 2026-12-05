const mysql = require('mysql2/promise');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let connection;
  try {
    const { sql } = JSON.parse(event.body || '{}');

    if (!sql || !sql.trim()) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'SQL-запрос пустой.' })
      };
    }

    // Защита от удаления всей базы или смены системных прав
    const forbidden = /\b(DROP\s+DATABASE|CREATE\s+DATABASE|USE\s+|GRANT\s+|REVOKE\s+)\b/i;
    if (forbidden.test(sql)) {
      return {
        statusCode: 403,
        body: JSON.stringify({ error: 'Запрещенная системная команда (USE / DROP DATABASE / GRANT).' })
      };
    }

    connection = await mysql.createConnection({
      host: process.env.TIDB_HOST,
      port: Number(process.env.TIDB_PORT || 4000),
      user: process.env.TIDB_USER,
      password: process.env.TIDB_PASSWORD,
      database: process.env.TIDB_DATABASE || 'sandbox_db',
      ssl: { rejectUnauthorized: true },
      multipleStatements: true
    });

    const startTime = Date.now();
    const [results] = await connection.query(sql);
    const executionTime = Date.now() - startTime;

    const normalized = Array.isArray(results) && results.length > 0 && (Array.isArray(results[0]) || results[0]?.affectedRows !== undefined)
      ? results
      : [results];

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ok: true,
        executionTime,
        results: normalized
      })
    };
  } catch (err) {
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ok: false,
        error: err.sqlMessage || err.message || 'Ошибка выполнения SQL'
      })
    };
  } finally {
    if (connection) await connection.end();
  }
};
