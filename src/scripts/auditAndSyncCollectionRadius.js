const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const { PrismaClient } = require('@prisma/client');
const { importTempCollectionExcel } = require('../controllers/tempCollectionImport.controller');

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const forceRadius = args.includes('--force-radius');
  const ispArg = args.find((a) => a.startsWith('--isp='));
  const fileArg = args.find((a) => a.startsWith('--file='));
  const ispId = ispArg ? Number(ispArg.split('=')[1]) : Number(process.env.DEFAULT_ISP_ID || 1);
  const filePath = fileArg ? fileArg.split('=')[1] : undefined;

  const prisma = new PrismaClient();
  try {
    const fakeReq = {
      prisma,
      ispId,
      body: {
        dryRun: apply ? 'false' : 'true',
        syncSkippedRadius: forceRadius ? 'true' : 'false',
        ...(filePath ? { filePath } : {})
      },
      query: {}
    };

    let statusCode = 200;
    const fakeRes = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        console.log(JSON.stringify({ statusCode, ...payload }, null, 2));
        return payload;
      }
    };

    await importTempCollectionExcel(fakeReq, fakeRes);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('[AUDIT & SYNC CLI ERROR]', err);
  process.exit(1);
});
