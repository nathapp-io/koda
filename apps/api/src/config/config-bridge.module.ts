import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_CFG, IAppConfig } from './app.config';
import { AUTH_CFG, IAuthConfig } from './auth.config';
import { RAG_CFG, IRagConfig } from './rag.config';
import { VCS_CFG, IVcsConfig } from './vcs.config';
import { LIVE_CFG, ILiveConfig } from './live.config';
import { WEBHOOK_CFG, IWebhookConfig } from './webhook.config';
import { FLEET_CFG, IFleetConfig } from './fleet.config';
import {
  IProviderCredentialsConfig,
  PROVIDER_CREDENTIALS_CFG,
} from './provider-credentials.config';
import { ISecretStoresConfig, SECRET_STORES_CFG } from './secret-stores.config';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from './two-factor.config';
import { EMAIL_CFG, type IEmailConfig } from './email.config';
import { TELEGRAM_CFG, type ITelegramConfig } from './telegram.config';

@Global()
@Module({
  providers: [
    {
      provide: APP_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<IAppConfig>('app');
        if (!cfg) throw new Error('ConfigBridgeModule: app config not loaded — ensure appConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: AUTH_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<IAuthConfig>('auth');
        if (!cfg) throw new Error('ConfigBridgeModule: auth config not loaded — ensure authConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: RAG_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<IRagConfig>('rag');
        if (!cfg) throw new Error('ConfigBridgeModule: rag config not loaded — ensure ragConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: VCS_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<IVcsConfig>('vcs');
        if (!cfg) throw new Error('ConfigBridgeModule: vcs config not loaded — ensure vcsConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: LIVE_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<ILiveConfig>('live');
        if (!cfg) throw new Error('ConfigBridgeModule: live config not loaded — ensure liveConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: WEBHOOK_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<IWebhookConfig>('webhook');
        if (!cfg) throw new Error('ConfigBridgeModule: webhook config not loaded — ensure webhookConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: FLEET_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<IFleetConfig>('fleet');
        if (!cfg) throw new Error('ConfigBridgeModule: fleet config not loaded — ensure fleetConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: PROVIDER_CREDENTIALS_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<IProviderCredentialsConfig>('providerCredentials');
        if (!cfg) throw new Error('ConfigBridgeModule: provider credential config not loaded — ensure providerCredentialsConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: SECRET_STORES_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<ISecretStoresConfig>('secretStores');
        if (!cfg) throw new Error('ConfigBridgeModule: secret stores config not loaded — ensure secretStoresConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: EMAIL_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<IEmailConfig>('email');
        if (!cfg) throw new Error('ConfigBridgeModule: email config not loaded — ensure emailConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: TWO_FACTOR_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<ITwoFactorConfig>('twoFactor');
        if (!cfg) throw new Error('ConfigBridgeModule: two-factor config not loaded — ensure twoFactorConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
    {
      provide: TELEGRAM_CFG,
      useFactory: (cs: ConfigService) => {
        const cfg = cs.get<ITelegramConfig>('telegram');
        if (!cfg) throw new Error('ConfigBridgeModule: telegram config not loaded — ensure telegramConfig is in ConfigModule.forRoot load array');
        return cfg;
      },
      inject: [ConfigService],
    },
  ],
  exports: [APP_CFG, AUTH_CFG, RAG_CFG, VCS_CFG, LIVE_CFG, WEBHOOK_CFG, FLEET_CFG, PROVIDER_CREDENTIALS_CFG, SECRET_STORES_CFG, TWO_FACTOR_CFG, EMAIL_CFG, TELEGRAM_CFG],
})
export class ConfigBridgeModule {}
