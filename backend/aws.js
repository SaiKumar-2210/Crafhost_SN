// AWS EC2 self-management via Instance Metadata Service (IMDSv2).
// Detects whether we run on EC2 and can stop our own instance
// (requires an IAM instance profile with ec2:StopInstances).

const IMDS_BASE = 'http://169.254.169.254/latest';

// null = not checked yet, false = not on AWS, object = { instanceId, region }
let awsInfo = null;

async function getImdsToken() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${IMDS_BASE}/api/token`, {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '21600' },
      signal: controller.signal
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null; // not on AWS / metadata blocked
  } finally {
    clearTimeout(timer);
  }
}

async function imdsGet(path, token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${IMDS_BASE}/meta-data/${path}`, {
      headers: { 'X-aws-ec2-metadata-token': token },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`IMDS ${path}: HTTP ${res.status}`);
    return (await res.text()).trim();
  } finally {
    clearTimeout(timer);
  }
}

async function detectAws() {
  const token = await getImdsToken();
  if (!token) {
    awsInfo = false;
    return awsInfo;
  }
  try {
    const instanceId = await imdsGet('instance-id', token);
    let region;
    try {
      region = await imdsGet('placement/region', token);
    } catch {
      // Older metadata: derive region from AZ (e.g. ap-south-1a -> ap-south-1)
      const az = await imdsGet('placement/availability-zone', token);
      region = az.replace(/[a-z]$/, '');
    }
    awsInfo = { instanceId, region };
    console.log(`[System] Running on AWS EC2: ${instanceId} (${region})`);
  } catch (e) {
    console.log(`[System] EC2 metadata incomplete, AWS features disabled: ${e.message}`);
    awsInfo = false;
  }
  return awsInfo;
}

function getAwsInfo() {
  return awsInfo;
}

async function stopThisInstance() {
  if (!awsInfo) throw new Error('Not running on AWS EC2');
  // Lazy require so non-AWS installs never load the SDK
  const { EC2Client, StopInstancesCommand } = require('@aws-sdk/client-ec2');
  // Credentials resolve automatically from the instance's IAM role via IMDS
  const client = new EC2Client({ region: awsInfo.region });
  await client.send(new StopInstancesCommand({ InstanceIds: [awsInfo.instanceId] }));
  return awsInfo;
}

module.exports = { detectAws, getAwsInfo, stopThisInstance };
