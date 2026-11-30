/**
 * Branch Helper Utility
 */

/**
 * Get all sub-branch IDs recursively for a given branch ID
 * @param {Object} prisma Prisma client instance
 * @param {number} branchId The root branch ID
 * @returns {Promise<number[]>} Array of all branch IDs in the hierarchy
 */
async function getAllSubBranchIds(prisma, branchId) {
    let allIds = [branchId];
    
    const subBranches = await prisma.branch.findMany({
        where: { 
            parentId: branchId,
            isDeleted: false 
        },
        select: { id: true }
    });

    for (const sub of subBranches) {
        const nestedIds = await getAllSubBranchIds(prisma, sub.id);
        allIds = allIds.concat(nestedIds);
    }

    return allIds;
}

/**
 * Get the branch filter for Prisma queries based on user role and selected branch
 * @param {Object} req Express request object
 * @param {string} fieldName The name of the field to filter on (default: 'branchId')
 * @returns {Promise<Object|undefined>} The 'where' clause for branch filtering
 */
async function getBranchFilter(req, fieldName = 'branchId') {
    const roleName = (typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').toLowerCase();
    const isGlobal = roleName === 'administrator' || 
                    roleName === 'admin' ||
                    roleName === 'isp_admin' ||
                    roleName === 'global manager' || 
                    roleName.startsWith('global ');
                    
    // If user has global access (Admin, Global Manager, Global Technical, Global Support, Global Marketing),
    // they see all data across all branches by default.
    if (isGlobal) {
        return undefined;
    }

    // Otherwise, we must filter for branch-level users (including Branch Support).
    // Use req.branchId if present, fallback to selectedBranchId, then user's primary branchId.
    const branchIdToFilter = req.branchId || req.selectedBranchId || req.user.branchId;

    if (branchIdToFilter) {
        const ids = await getAllSubBranchIds(req.prisma, Number(branchIdToFilter));
        return { [fieldName]: { in: ids } };
    }

    // Fallback to user's assigned userBranches if no primary/selected branchId
    const assignedBranchIds = Array.isArray(req.user?.userBranches)
        ? req.user.userBranches.map(ub => Number(ub.branchId)).filter(Boolean)
        : [];
    if (assignedBranchIds.length > 0) {
        const allIds = new Set();
        for (const bId of assignedBranchIds) {
            const subIds = await getAllSubBranchIds(req.prisma, bId);
            subIds.forEach(id => allIds.add(id));
        }
        return { [fieldName]: { in: Array.from(allIds) } };
    }

    return { [fieldName]: -1 }; // Deny access if no branch context
}

module.exports = {
    getAllSubBranchIds,
    getBranchFilter
};
