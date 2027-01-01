const db = require("./db");
const { fromDatabase } = require("./request-mapper");
async function saveAll(requests) {
  const client = await db.connect();

  try {
    await client.query("BEGIN");

    for (const request of requests) {
      await client.query(
        `INSERT INTO requests
          (id, guest_name, title, url, message, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO UPDATE SET
          guest_name = EXCLUDED.guest_name,
          title = EXCLUDED.title,
          url = EXCLUDED.url,
          message = EXCLUDED.message,
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at`,
        [
          request.id,
          request.guestName,
          request.title,
          request.url,
          request.message || "",
          request.status,
          request.createdAt,
          request.updatedAt
        ]
      );
    }

    const ids = requests.map(request => request.id);

    if (ids.length > 0) {
      await client.query(
        "DELETE FROM requests WHERE NOT (id = ANY($1::uuid[]))",
        [ids]
      );
    } else {
      await client.query("DELETE FROM requests");
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
async function getAll() {
  const result = await db.query(
    "SELECT * FROM requests ORDER BY created_at ASC"
  );
  return result.rows.map(fromDatabase);
}

async function getById(id) {
  const result = await db.query(
    "SELECT * FROM requests WHERE id = $1",
    [id]
  );
  return result.rows[0] ? fromDatabase(result.rows[0]) : null;
}

async function create(request) {
  const result = await db.query(
    `INSERT INTO requests
      (id, guest_name, title, url, message, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      request.id,
      request.guestName,
      request.title,
      request.url,
      request.message || "",
      request.status,
      request.createdAt,
      request.updatedAt
    ]
  );

  return fromDatabase(result.rows[0]);
}

async function updateStatus(id, status) {
  const client = await db.connect();

  try {
    await client.query("BEGIN");

    if (status === "playing") {
      await client.query(
        `UPDATE requests
         SET status = 'approved', updated_at = NOW()
         WHERE status = 'playing' AND id != $1`,
        [id]
      );
    }

    const result = await client.query(
      `UPDATE requests
       SET status = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, status]
    );

    await client.query("COMMIT");

    return result.rows[0] ? fromDatabase(result.rows[0]) : null;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function remove(id) {
  const result = await db.query(
    "DELETE FROM requests WHERE id = $1 RETURNING id",
    [id]
  );
  return result.rowCount > 0;
}

async function clear(scope) {
  const result = scope === "all"
    ? await db.query("DELETE FROM requests")
    : await db.query(
        "DELETE FROM requests WHERE status IN ('played', 'rejected')"
      );

  return result.rowCount;
}

module.exports = {
  saveAll,
  getAll,
  getById,
  create,
  updateStatus,
  remove,
  clear
};