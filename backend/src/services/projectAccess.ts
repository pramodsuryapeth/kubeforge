import Project from '../models/Project.ts';
/** The project with this id that belongs to the signed-in user, or null (also for malformed ids). Other users' projects look like 404s. */
async function findOwned(id: any, userId: any) {
  try {
    return await Project.findOne({ _id: id, owner: userId });
  } catch (err) {
    if (err.name === 'CastError') return null;
    throw err;
  }
}

export default { findOwned };

export { findOwned };
