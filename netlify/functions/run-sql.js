const mysql = require('mysql2/promise');

function splitSqlStatements(rawSql) {
  let delimiter = ';';
  const lines = rawSql.split(/\r?\n/);
  const statements = [];
  let buffer = '';

  for (const line of lines) {
    const trimmed = line.trim();
    const delimMatch = trimmed.match(/^DELIMITER\s+(\S+)$/i);
    if (delimMatch) {
      if (buffer.trim()) {
        statements.push(buffer.trim());
        buffer = '';
      }
      delimiter = delimMatch[1];
      continue;
    }

    buffer += line + '\n';
    while (true) {
      const idx = buffer.indexOf(delimiter);
      if (idx === -1) break;
      const stmt = buffer.slice(0, idx).trim();
      if (stmt) statements.push(stmt);
      buffer = buffer.slice(idx + delimiter.length);
    }
  }
  if (buffer.trim()) statements.push(buffer.trim());
  return statements;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let connection;
  try {
    const { sql } = JSON.parse(event.body || '{}');
    if (!sql || !sql.trim()) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: false, error: 'SQL-запрос пустой.' })
      };
    }

    const forbidden = /\b(DROP\s+DATABASE|CREATE\s+DATABASE|USE\s+|GRANT\s+|REVOKE\s+)\b/i;
    if (forbidden.test(sql)) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: false, error: 'Запрещена системная команда (USE / DROP DATABASE / GRANT).' })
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

    const statements = splitSqlStatements(sql);
    const startTime = Date.now();
    const allResults = [];

    for (const stmt of statements) {
      const [res] = await connection.query(stmt);
      if (Array.isArray(res) && res.length > 0 && (Array.isArray(res[0]) || res[0]?.affectedRows !== undefined)) {
        allResults.push(...res);
      } else {
        allResults.push(res);
      }
    }

    const executionTime = Date.now() - startTime;

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ok: true,
        executionTime,
        results: allResults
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
