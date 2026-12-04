// G3: process lifecycle flag read by /api/ready. Once shutdown starts the process stops
// reporting ready, so a load balancer takes it out of rotation while in-flight work drains.
let shuttingDown = false;

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function setShuttingDown(value: boolean): void {
  shuttingDown = value;
}
