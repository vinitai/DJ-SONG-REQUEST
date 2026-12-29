function toDatabase(request) {
  return {
    id: request.id,
    guest_name: request.guestName,
    title: request.title,
    url: request.url,
    message: request.message || "",
    status: request.status,
    created_at: request.createdAt,
    updated_at: request.updatedAt
  };
}

function fromDatabase(row) {
  return {
    id: row.id,
    guestName: row.guest_name,
    title: row.title,
    url: row.url,
    message: row.message || "",
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    localMatches: []
  };
}

module.exports = {
  toDatabase,
  fromDatabase
};