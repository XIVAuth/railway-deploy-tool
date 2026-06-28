import * as core from "@actions/core";
import {
  RailwayClient,
  projectToken as getProjectToken,
  serviceInstanceDeployV2,
  deployment,
} from "@crisog/railway-sdk";

const RAILWAY_DASHBOARD = "https://railway.com";

const DEPLOY_FINAL_RESULTS = new Set([
  "SUCCESS",
  "FAILED",
  "CRASHED",
  "REMOVED",
  "SKIPPED",
  "NEEDS_APPROVAL",
]);

async function pollForResult(
  deploymentId: string,
  client: RailwayClient,
  onStatus: (status: string) => void,
  intervalMs = 5_000,
  timeoutMs = 10 * 60 * 1000,
): Promise<{ status: string; url?: string | null; staticUrl?: string | null }> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: string | null = null;

  while (Date.now() < deadline) {
    const result = await deployment(client, {
      variables: { id: deploymentId },
    });
    if (result.isErr()) throw result.error;

    const { status, url, staticUrl } = result.value.deployment;

    if (status !== lastStatus) {
      onStatus(status);
      lastStatus = status;
    }

    if (DEPLOY_FINAL_RESULTS.has(status)) {
      return { status, url, staticUrl };
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(
    `Timed out after ${timeoutMs / 1000}s waiting for deployment ${deploymentId} to reach a terminal state. ` +
      `Last known status: ${lastStatus ?? "unknown"}`,
  );
}

async function run(): Promise<void> {
  const token = core.getInput("railway_token", { required: true });
  const serviceId = core.getInput("service_id", { required: true });
  const commitSha = core.getInput("commit_sha", { required: true });
  const shouldWait = core.getInput("wait_for_deploy") !== "false";

  const ghRepo = process.env.GITHUB_REPOSITORY ?? "";

  const client = new RailwayClient({ token, tokenType: "project" });

  // Resolve environment + project from the token itself.
  const tokenInfoResult = await getProjectToken(client);
  if (tokenInfoResult.isErr()) throw tokenInfoResult.error;

  const { environmentId, projectId } = tokenInfoResult.value.projectToken;

  core.info(
    `Deploying commit ${commitSha} to service ${serviceId} / env ${environmentId}`,
  );

  // Sanity check: confirm the service is connected to this repo.
  let serviceRepo: string | null = null;

  try {
    const result = await client.request<{
      serviceInstance: { source?: { repo?: string } | null };
    }>({
      query: `
        query GetServiceSource($serviceId: String!, $environmentId: String!) {
          serviceInstance(serviceId: $serviceId, environmentId: $environmentId) {
            source { repo }
          }
        }`,
      variables: { serviceId, environmentId },
    });

    if (result.isErr()) throw result.error;

    serviceRepo = result.value.serviceInstance.source?.repo ?? null;
  } catch (err) {
    core.warning(`Service instance lookup failed, skipping repo check: ${err}`);
  }

  if (serviceRepo && serviceRepo !== ghRepo) {
    throw new Error(
      `Repo mismatch: Railway service is connected to "${serviceRepo}" ` +
        `but this workflow is running in "${ghRepo}". ` +
        `Check that RAILWAY_SERVICE_ID is set correctly.`,
    );
  }

  core.info("Calling serviceInstanceDeployV2...");
  const deployResult = await serviceInstanceDeployV2(client, {
    variables: { serviceId, environmentId, commitSha },
  });

  if (deployResult.isErr()) throw deployResult.error;

  const deploymentId = deployResult.value.serviceInstanceDeployV2;
  core.setOutput("deployment_id", deploymentId);

  const logsUrl =
    `${RAILWAY_DASHBOARD}/project/${projectId}/service/${serviceId}` +
    `?environmentId=${environmentId}&deploymentId=${deploymentId}`;

  core.info(`Deployment triggered: ${deploymentId}`);
  core.info(`Logs: ${logsUrl}`);

  if (!shouldWait) {
    core.info("Not waiting for deployment to finish. Good luck!");
    core.setOutput("deployment_succeeded", false);
    return;
  }

  core.info("Waiting for deployment to reach a terminal state...");

  const pollResult = await pollForResult(deploymentId, client, (s) =>
    core.info(`  Deployment status: ${s}`),
  );

  core.setOutput("deployment_status", pollResult.status);
  core.setOutput("deployment_succeeded", pollResult.status === "SUCCESS");

  if (pollResult.status === "SUCCESS") {
    core.info("Deployment succeeded!");
    if (pollResult.url ?? pollResult.staticUrl) {
      core.info(`   URL: ${pollResult.url ?? pollResult.staticUrl}`);
    }
  } else {
    core.error(
      `Deployment ${deploymentId} ended with status: ${pollResult.status}`,
    );
    core.error(`   View logs at: ${logsUrl}`);

    await core.summary
      .addHeading("Railway Deployment Failed", 2)
      .addRaw(`**Status:** \`${pollResult.status}\`\n\n`)
      .addRaw(`**Deployment ID:** \`${deploymentId}\`\n\n`)
      .addLink("View deploy logs on Railway", logsUrl)
      .write();

    core.setFailed(`Deployment ended with status: ${pollResult.status}`);
  }
}

run().catch((err) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
