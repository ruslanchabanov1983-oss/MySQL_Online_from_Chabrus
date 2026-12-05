const mysql = require('mysql2/promise');
const crypto = require('crypto');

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
    const body = JSON.parse(event.body || '{}');
    const { action = 'run', sql = '', snippetId = '', title = 'queries.sql', userEmail = '' } = body;

    connection = await mysql.createConnection({
      host: process.env.TIDB_HOST,
      port: Number(process.env.TIDB_PORT || 4000),
      user: process.env.TIDB_USER,
      password: process.env.TIDB_PASSWORD,
      database: process.env.TIDB_DATABASE || 'sandbox_db',
      ssl: { rejectUnauthorized: true },
      multipleStatements: true
    });

    // Системная таблица для постоянных ссылок (не удаляется при сбросе песочницы)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS _saved_snippets (
        id VARCHAR(16) PRIMARY KEY,
        user_email VARCHAR(190),
        title VARCHAR(100),
        code MEDIUMTEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 1. Сохранение ссылки (кнопка Save)
    if (action === 'save') {
      const id = snippetId || crypto.randomBytes(4).toString('hex');
      await connection.query(
        `INSERT INTO _saved_snippets (id, user_email, title, code)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE code = VALUES(code), title = VALUES(title), user_email = COALESCE(NULLIF(VALUES(user_email), ''), user_email)`,
        [id, userEmail || null, title, sql]
      );
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true, id })
      };
    }

    // 2. Загрузка кода по ссылке (?id=...)
    if (action === 'load') {
      const [rows] = await connection.query(
        'SELECT id, title, code, user_email, created_at FROM _saved_snippets WHERE id = ?',
        [snippetId]
      );
      if (!rows.length) {
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ok: false, error: 'Ссылка не найдена.' })
        };
      }
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true, snippet: rows[0] })
      };
    }

    // 3. Список сохранённых кодов текущего Google-аккаунта
    if (action === 'list') {
      if (!userEmail) {
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ok: true, items: [] })
        };
      }
      const [rows] = await connection.query(
        'SELECT id, title, created_at FROM _saved_snippets WHERE user_email = ? ORDER BY created_at DESC LIMIT 50',
        [userEmail]
      );
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true, items: rows })
      };
    }

    // 4. Выполнение SQL-запроса (кнопка Run)
    if (!sql || !sql.trim()) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: false, error: 'SQL-запрос пустой.' })
      };
    }

    const forbidden = /\b(DROP\s+DATABASE|CREATE\s+DATABASE|USE\s+|GRANT\s+|REVOKE\s+|_saved_snippets)\b/i;
    if (forbidden.test(sql)) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: false, error: 'Запрещена системная команда.' })
      };
    }

    // Очистка пользовательских таблиц перед запуском (как в OneCompiler)
    await connection.query('SET FOREIGN_KEY_CHECKS = 0;');
    const [tables] = await connection.query('SHOW TABLES;');
    for (const row of tables) {
      const tableName = Object.values(row)[0];
      if (tableName !== '_saved_snippets') {
        await connection.query(`DROP TABLE IF EXISTS \`${tableName}\`;`);
      }
    }
    await connection.query('SET FOREIGN_KEY_CHECKS = 1;');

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
