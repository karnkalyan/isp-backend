require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const { syncRejectedDialInPasswords } = require('../src/services/radiusAutoPassword.service');

function getArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

async function main() {
  const ispArg = getArg('isp-id');
  const rawLimit = getArg('limit');
  const limit = rawLimit === 'all' ? 'all' : (rawLimit !== null ? Number(rawLimit) : 10000);
  const disconnectSession = !process.argv.includes('--no-disconnect');

  const ispIds = ispArg
    ? [Number(ispArg)]
    : (await prisma.iSP.findMany({ where: { isDeleted: false }, select: { id: true } })).map((i) => i.id);

  for (const ispId of ispIds) {
    console.log(`[radius:resync-passwords] Running for ISP #${ispId} (limit=${limit}, disconnectSession=${disconnectSession})...`);
    const result = await syncRejectedDialInPasswords(ispId, prisma, {
      forceResync: true,
      limit,
      disconnectSession,
    });
    console.log(JSON.stringify({ ispId, ...result }, null, 2));
  }
}

main()
  .catch((err) => {
    console.error('[radius:resync-passwords] Fatal error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
