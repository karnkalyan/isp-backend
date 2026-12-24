const path = require('path');
const fs = require('fs');
const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
const { queueSoftwareSupportEmail } = require('../utils/softwareSupportMailer');
const { logAudit } = require('../utils/auditLogger');

const VALID_STATUSES = ['OPENED', 'ON_PROGRESS', 'REVIEW', 'CLOSED'];
const VALID_TYPES = ['URGENT', 'HIGH', 'CASUAL', 'LOW', 'BUG', 'FEATURE_REQUEST'];

function normalizeStatus(raw = 'OPENED') {
  const s = String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (s === 'CREATED' || s === 'OPEN' || s === 'OPENED') return 'OPENED';
  if (s === 'ON_PROGRESS' || s === 'IN_PROGRESS' || s === 'PROGRESS') return 'ON_PROGRESS';
  if (s === 'REVIEW' || s === 'IN_REVIEW' || s === 'UNDER_REVIEW') return 'REVIEW';
  if (s === 'CLOSE' || s === 'CLOSED' || s === 'RESOLVED') return 'CLOSED';
  return VALID_STATUSES.includes(s) ? s : 'OPENED';
}

function normalizeIssueType(raw = 'CASUAL') {
  const t = String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (VALID_TYPES.includes(t)) return t;
  if (t === 'CRITICAL' || t === 'EMERGENCY') return 'URGENT';
  if (t === 'NORMAL' || t === 'GENERAL') return 'CASUAL';
  if (t === 'FEATURE') return 'FEATURE_REQUEST';
  return 'CASUAL';
}

function parseJsonArray(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Ensures uploaded screenshot is converted/compressed to .webp if `sharp` is present.
 * Frontend already compresses and converts via Canvas to .webp before upload.
 */
async function normalizeUploadedScreenshot(file) {
  if (!file || !file.path) return null;
  let finalPath = file.path;
  let finalFilename = file.filename;
  let finalSize = file.size || 0;
  let finalMime = file.mimetype || 'image/webp';

  try {
    const sharp = require('sharp');
    const dir = path.dirname(file.path);
    const base = path.basename(file.filename, path.extname(file.filename));
    const webpFilename = `${base}.webp`;
    const webpPath = path.join(dir, `${base}.compressed.webp`);

    await sharp(file.path)
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(webpPath);

    const compressedSize = fs.statSync(webpPath).size;
    if (compressedSize > 0) {
      const targetPath = path.join(dir, webpFilename);
      if (fs.existsSync(file.path) && file.path !== targetPath) {
        fs.unlinkSync(file.path);
      }
      fs.renameSync(webpPath, targetPath);
      finalPath = targetPath;
      finalFilename = webpFilename;
      finalSize = compressedSize;
      finalMime = 'image/webp';
    } else if (fs.existsSync(webpPath)) {
      fs.unlinkSync(webpPath);
    }
  } catch (_) {
    // Keep client-converted WebP upload as-is when sharp isn't installed
  }

  return {
    url: `/uploads/software-support/${finalFilename}`,
    filename: finalFilename,
    originalName: file.originalname || finalFilename,
    mimeType: finalMime,
    size: finalSize
  };
}

function serializeIssue(issue) {
  if (!issue) return null;
  return {
    ...issue,
    screenshots: parseJsonArray(issue.screenshotsJson),
    comments: Array.isArray(issue.comments)
      ? issue.comments.map((c) => ({
          ...c,
          attachments: parseJsonArray(c.attachmentsJson)
        }))
      : undefined
  };
}

async function listIssues(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const ispId = Number(req.ispId);
    const { status, issueType, search } = req.query;

    const where = {
      ...(req.user?.isPlatformSuperAdmin && String(req.query.scope || '').toLowerCase() === 'all'
        ? {}
        : { ispId })
    };

    if (status && status !== 'ALL') {
      where.status = normalizeStatus(status);
    }
    if (issueType && issueType !== 'ALL') {
      where.issueType = normalizeIssueType(issueType);
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { ticketNumber: { contains: q } },
        { title: { contains: q } },
        { moduleName: { contains: q } },
        { referenceContext: { contains: q } },
        { description: { contains: q } },
        { scenario: { contains: q } }
      ];
    }

    const issues = await req.prisma.softwareSupportIssue.findMany({
      where,
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } },
        _count: { select: { comments: true } }
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
    });

    const summary = {
      total: issues.length,
      opened: issues.filter((i) => i.status === 'OPENED').length,
      onProgress: issues.filter((i) => i.status === 'ON_PROGRESS').length,
      review: issues.filter((i) => i.status === 'REVIEW').length,
      closed: issues.filter((i) => i.status === 'CLOSED').length,
      urgent: issues.filter((i) => i.issueType === 'URGENT' && i.status !== 'CLOSED').length
    };

    return res.json({
      success: true,
      data: issues.map(serializeIssue),
      summary
    });
  } catch (err) {
    next(err);
  }
}

async function getIssueById(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid issue ID' });
    }

    const issue = await req.prisma.softwareSupportIssue.findFirst({
      where: {
        id,
        ...(req.user?.isPlatformSuperAdmin ? {} : { ispId: Number(req.ispId) })
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } },
        comments: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                isPlatformSuperAdmin: true,
                role: { select: { name: true } }
              }
            }
          },
          orderBy: { createdAt: 'asc' }
        }
      }
    });

    if (!issue) {
      return res.status(404).json({ error: 'Software support issue not found' });
    }

    return res.json({ success: true, data: serializeIssue(issue) });
  } catch (err) {
    next(err);
  }
}

async function createIssue(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const ispId = Number(req.ispId);
    const title = String(req.body?.title || '').trim();
    const moduleName = String(req.body?.moduleName || '').trim() || null;
    const frequency = String(req.body?.frequency || '').trim() || null;
    const referenceContext = String(req.body?.referenceContext || '').trim() || null;
    const description = String(req.body?.description || '').trim();
    const scenario = String(req.body?.scenario || '').trim() || null;
    const expectedBehavior = String(req.body?.expectedBehavior || '').trim() || null;
    const actualBehavior = String(req.body?.actualBehavior || '').trim() || null;
    const issueType = normalizeIssueType(req.body?.issueType || req.body?.priority || 'CASUAL');
    const pageUrl = String(req.body?.pageUrl || '').trim() || null;
    const environmentInfo = String(req.body?.environmentInfo || '').trim() || null;

    if (!title || title.length < 3) {
      return res.status(400).json({ error: 'Case title must be at least 3 characters.' });
    }
    if (!description || description.length < 5) {
      return res.status(400).json({ error: 'Detailed description is required.' });
    }

    const uploadedScreenshots = [];
    for (const file of (Array.isArray(req.files) ? req.files : [])) {
      const processed = await normalizeUploadedScreenshot(file);
      if (processed) uploadedScreenshots.push(processed);
    }

    const lastIssue = await req.prisma.softwareSupportIssue.findFirst({
      orderBy: { id: 'desc' },
      select: { id: true }
    });
    const nextNum = Number(lastIssue?.id || 0) + 1;
    const ticketNumber = `SSF-${String(nextNum).padStart(4, '0')}-${Date.now().toString().slice(-4)}`;

    const created = await req.prisma.softwareSupportIssue.create({
      data: {
        ticketNumber,
        ispId,
        branchId: req.selectedBranchId ? Number(req.selectedBranchId) : (req.user?.branchId ? Number(req.user.branchId) : null),
        createdById: Number(req.user.id),
        title: title.slice(0, 255),
        moduleName: moduleName ? moduleName.slice(0, 120) : null,
        frequency: frequency ? frequency.slice(0, 80) : null,
        referenceContext: referenceContext ? referenceContext.slice(0, 255) : null,
        description,
        scenario,
        expectedBehavior,
        actualBehavior,
        issueType,
        status: 'OPENED',
        screenshotsJson: uploadedScreenshots.length ? JSON.stringify(uploadedScreenshots) : null,
        pageUrl: pageUrl ? pageUrl.slice(0, 500) : null,
        environmentInfo
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });

    queueSoftwareSupportEmail(req.prisma, {
      eventType: 'CREATED',
      issue: created,
      actor: created.createdBy
    });

    await logAudit(req.prisma, req.user.id, 'SOFTWARE_SUPPORT_CREATE', {
      issueId: created.id,
      ticketNumber: created.ticketNumber,
      issueType: created.issueType,
      title: created.title
    }, req);

    return res.status(201).json({
      success: true,
      message: 'Software support issue created and queued for email notification.',
      data: serializeIssue(created)
    });
  } catch (err) {
    next(err);
  }
}

async function addComment(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const id = Number(req.params.id);
    const commentText = String(req.body?.comment || '').trim();
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid issue ID' });
    }
    if (!commentText) {
      return res.status(400).json({ error: 'Reply comment cannot be empty.' });
    }

    const issue = await req.prisma.softwareSupportIssue.findFirst({
      where: {
        id,
        ...(req.user?.isPlatformSuperAdmin ? {} : { ispId: Number(req.ispId) })
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: 'Software support issue not found' });
    }

    const attachments = [];
    for (const file of (Array.isArray(req.files) ? req.files : [])) {
      const processed = await normalizeUploadedScreenshot(file);
      if (processed) attachments.push(processed);
    }

    const comment = await req.prisma.softwareSupportComment.create({
      data: {
        issueId: issue.id,
        userId: Number(req.user.id),
        comment: commentText,
        attachmentsJson: attachments.length ? JSON.stringify(attachments) : null
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            isPlatformSuperAdmin: true,
            role: { select: { name: true } }
          }
        }
      }
    });

    await req.prisma.softwareSupportIssue.update({
      where: { id: issue.id },
      data: { updatedAt: new Date() }
    });

    queueSoftwareSupportEmail(req.prisma, {
      eventType: 'COMMENT',
      issue,
      comment,
      actor: comment.user
    });

    return res.status(201).json({
      success: true,
      data: {
        ...comment,
        attachments: parseJsonArray(comment.attachmentsJson)
      }
    });
  } catch (err) {
    next(err);
  }
}

async function updateStatus(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid issue ID' });
    }

    const issue = await req.prisma.softwareSupportIssue.findFirst({
      where: {
        id,
        ...(req.user?.isPlatformSuperAdmin ? {} : { ispId: Number(req.ispId) })
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: 'Software support issue not found' });
    }

    const nextStatus = normalizeStatus(req.body?.status);
    const note = String(req.body?.note || '').trim();
    const prevStatus = issue.status;

    const updated = await req.prisma.softwareSupportIssue.update({
      where: { id: issue.id },
      data: {
        status: nextStatus,
        closedAt: nextStatus === 'CLOSED' ? new Date() : null
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });

    const statusComment = await req.prisma.softwareSupportComment.create({
      data: {
        issueId: issue.id,
        userId: Number(req.user.id),
        statusFrom: prevStatus,
        statusTo: nextStatus,
        comment: note
          ? `Status changed from ${prevStatus} to ${nextStatus}: ${note}`
          : `Status changed from ${prevStatus} to ${nextStatus}`
      },
      include: {
        user: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });

    queueSoftwareSupportEmail(req.prisma, {
      eventType: 'STATUS',
      issue: updated,
      comment: statusComment,
      actor: statusComment.user
    });

    await logAudit(req.prisma, req.user.id, 'SOFTWARE_SUPPORT_STATUS', {
      issueId: issue.id,
      ticketNumber: issue.ticketNumber,
      statusFrom: prevStatus,
      statusTo: nextStatus
    }, req);

    return res.json({
      success: true,
      message: `Issue status updated to ${nextStatus}`,
      data: serializeIssue(updated)
    });
  } catch (err) {
    next(err);
  }
}

async function deleteIssue(req, res) {
  return res.status(403).json({
    error: 'Software support forum issues are permanent audit records and cannot be deleted, even by administrators.'
  });
}

module.exports = {
  listIssues,
  getIssueById,
  createIssue,
  addComment,
  updateStatus,
  deleteIssue,
  VALID_STATUSES,
  VALID_TYPES
};
