import 'reflect-metadata';
import { MISFIT_REASONS } from '../../dashboard/dashboard.types';
import { PlacementMisfitDto } from './fleet-job.dto';

/**
 * US-005: a new placement misfit has to reach both places the clients read it from — the dashboard's reason list
 * (`MISFIT_REASONS`, which the dashboard and credential-board DTOs publish) and the placement summary's own enum
 * (`PlacementMisfitDto`, the `FleetJobDto` misfit reason the job page renders).
 */

/** `@nestjs/swagger`'s ApiProperty stores its options under this metadata key on the prototype. */
const SWAGGER_MODEL_PROPERTIES = 'swagger/apiModelProperties';

const placementMisfitEnum = (): string[] => {
  const metadata = Reflect.getMetadata(SWAGGER_MODEL_PROPERTIES, PlacementMisfitDto.prototype, 'reason') as { enum?: string[] } | undefined;
  return metadata?.enum ?? [];
};

describe('fleet misfit reason lists (US-005)', () => {
  it("AC-12: the dashboard's misfit reason list includes agents_run", () => {
    expect(MISFIT_REASONS).toContain('agents_run');
  });

  it('AC-12: the PlacementMisfitDto enum includes agents_run', () => {
    // Guard the probe itself: an empty enum would make the assertion below vacuous.
    expect(placementMisfitEnum()).toContain('capacity');
    expect(placementMisfitEnum()).toContain('agents_run');
  });
});

describe('fleet misfit reason lists (US-001 built-in explore)', () => {
  it('AC-6: dashboard misfit reasons include builtin_explore', () => {
    expect(MISFIT_REASONS).toContain('builtin_explore');
  });

  it('AC-7: PlacementMisfitDto Swagger enum includes builtin_explore', () => {
    expect(placementMisfitEnum()).toContain('capacity');
    expect(placementMisfitEnum()).toContain('builtin_explore');
  });
});

/** thread-images US-007: the image capability refusal has to reach the same two lists as every other misfit. */
describe('fleet misfit reason lists (thread-images US-007)', () => {
  it("AC-7: the dashboard's misfit reason list includes thread_images", () => {
    expect(MISFIT_REASONS).toContain('thread_images');
  });

  it('the PlacementMisfitDto enum includes thread_images', () => {
    expect(placementMisfitEnum()).toContain('capacity');
    expect(placementMisfitEnum()).toContain('thread_images');
  });
});
