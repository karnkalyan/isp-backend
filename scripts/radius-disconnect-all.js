require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const { disconnectAllActiveRadiusSessions } = require('../src/services/radiusMaintenance.service');

function getArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

async function main() {
  const ispArg = getArg('isp-id');

  const ispIds = ispArg
    ? [Number(ispArg)]
    : (await prisma.iSP.findMany({ where: { isDeleted: false }, select: { id: true } })).map((i) => i.id);

  for (const ispId of ispIds) {
    console.log(`[radius:disconnect-all] Sending CoA disconnect to all active sessions for ISP #${ispId}...`);
    try {
      const result = await disconnectAllActiveRadiusSessions(ispId);
      console.log(JSON.stringify(result, null, 2));
    } catch (err) {
      console.warn(`[radius:disconnect-all] ISP #${ispId} skipped: ${err.message}`);
    }
  }
}

main()
  .catch((err) => {
    console.error('[radius:disconnect-all] Fatal error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
