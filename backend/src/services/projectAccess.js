const Project = require('../models/Project');

/** The project with this id that belongs to the signed-in user, or null (also for malformed ids). Other users' projects look like 404s. */
async function findOwned(id, userId) {
  try {
    return await Project.findOne({ _id: id, owner: userId });
  } catch (err) {
    if (err.name === 'CastError') return null;
    throw err;
  }
}

module.exports = { findOwned };
