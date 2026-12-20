const fs = require('node:fs/promises');
const path = require('node:path');
const S3rver = require('s3rver');

const [port, directory, bucket] = process.argv.slice(2);

async function start() {
  await fs.mkdir(path.join(directory, bucket), { recursive: true });
  const instance = new S3rver({
    hostname: '127.0.0.1',
    port: Number(port),
    directory,
    silent: true,
  });
  const server = instance.run(error => {
    if (error) {
      console.error(error);
      process.exit(1);
    }
    process.stdout.write('S3 emulator ready\n');
  });

  async function stop() {
    server.close(() => process.exit(0));
  }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

start().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
