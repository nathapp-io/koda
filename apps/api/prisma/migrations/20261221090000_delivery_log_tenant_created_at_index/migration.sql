-- @nathapp/nestjs-notify-prisma 1.6: tenant/creation-time index used by delivery-log retention.
CREATE INDEX "delivery_logs_tenant_id_created_at_idx" ON "delivery_logs"("tenant_id", "created_at");
