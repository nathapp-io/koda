import { ApiProperty } from '@nestjs/swagger';
import type { ModelProviderRow, ModelProviders } from '../model-providers';

/**
 * Fleet model access: one model provider, as the project's model access tab reads it. Provider ids and
 * booleans only — never a credential kind, an expiry, a runner name or a key.
 */
export class ModelProviderRowDto implements ModelProviderRow {
  @ApiProperty({ description: 'The provider id a runner profile or a koda key names' }) providerId: string;
  @ApiProperty({ description: 'An enabled, online runner reports an available login for this provider' })
  runnerLogin: boolean;
  @ApiProperty({ description: "koda's vault holds an active GLOBAL or PROJECT key for this provider" })
  kodaKey: boolean;
}

export class ModelProvidersDto implements ModelProviders {
  @ApiProperty({ type: [ModelProviderRowDto], description: 'Model providers only: tool providers are excluded' })
  providers: ModelProviderRow[];
  @ApiProperty({ description: 'Enabled, online runners whose capabilities report the provider vault' })
  vaultRunners: number;
  @ApiProperty({ description: 'A runner login covers some provider, or a koda key does and a vault runner can serve it' })
  modelAvailable: boolean;
}
