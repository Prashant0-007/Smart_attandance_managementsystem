// Holds the Socket.IO server instance so services can emit real-time events.
let io = null;

module.exports = {
  setIO(instance) {
    io = instance;
  },
  getIO() {
    return io;
  },
  emitToUser(userId, event, payload) {
    if (!io || !userId) return false;
    io.to(`user:${String(userId)}`).emit(event, payload);
    return true;
  },
  emitToRole(role, event, payload) {
    if (!io) return false;
    io.to(`role:${role}`).emit(event, payload);
    return true;
  },
  emitBroadcast(event, payload) {
    if (!io) return false;
    io.emit(event, payload);
    return true;
  },
};
