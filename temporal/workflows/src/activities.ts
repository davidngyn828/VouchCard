import { sweep, type Deps, type SweepResult } from './sweep';

export const createActivities = (deps: Deps) => ({ runSweep: (): Promise<SweepResult> => sweep(deps) });
export type Activities = ReturnType<typeof createActivities>;
