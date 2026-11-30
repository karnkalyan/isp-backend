// src/routes/authRoutes.js
const express           = require('express');
const multer            = require('multer');
const path              = require('path');
const { login, refresh, logout, googleLogin, forgotPassword, resetPassword, me, switchBranch, switchUser, updateMyProfile, changeMyPassword } = require('../controllers/auth.controller');

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.resolve(__dirname, '../../uploads')),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9.]/g, '_')}`)
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

module.exports = (prisma) => {
  const router = express.Router();
  const isAuthenticated = require('../middlewares/isAuthenticated')(prisma);

  // Public routes (no auth required)
  router.post('/login',   login);
  router.post('/refresh', refresh);
  router.post('/logout',  logout);
  router.post('/google', googleLogin);
  router.post('/forgot-password', forgotPassword);
  router.post('/reset-password', resetPassword);

  // Protected routes (auth required)
  router.get('/me', isAuthenticated, me);
  router.put('/profile', isAuthenticated, upload.single('profilePicture'), updateMyProfile);
  router.post('/change-password', isAuthenticated, changeMyPassword);
  router.post('/switch-branch', isAuthenticated, switchBranch);
  router.post('/switch-user', isAuthenticated, switchUser);

  return router;
};
