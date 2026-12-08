export function assignment() {
  return {
    jobId: "test-A-observation-1", taskId: "qa123", reference: "TEST-A",
    opensAt: "2024-01-01T10:00:00Z", startDeadline: "2024-01-01T10:10:00Z",
    scheduler: {
      source: "scheduler/test-run-1", state: "completed", runId: "run-1", resultRunId: "run-1",
      observedAt: "2024-01-01T10:15:00Z", startedAt: "2024-01-01T10:01:00Z", completedAt: "2024-01-01T10:03:00Z",
      result: "TEST-A https://app.clickup.com/t/qa123?comment=123",
    },
  };
}
export const receipt = { id: "123", createdAt: "2024-01-01T10:02:00.000Z" };
