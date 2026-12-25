import { FleetJobKind } from '../../common/enums';

const VARIABLE_COMMANDS: readonly string[] = [FleetJobKind.RUN, FleetJobKind.FIX, FleetJobKind.AGENT];

/** Whether a job of this command receives its scope's job variables (for FIX, the runner sets them on the fix step only). */
export const takesJobVariables = (command: string): boolean => VARIABLE_COMMANDS.includes(command);
