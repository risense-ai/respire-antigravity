import { RuntimeClient } from './respire-runtime-client.mjs';

export const PRE_COMMIT_503_PHASES = new Set(['queue_timeout', 'queue_full', 'store_not_ready', 'check_timeout']);

export class Runtime extends RuntimeClient {
  async bind() {
    await this.connect();
    const { account_id, instance_id, generation, data_dir, space_id } = this.healthInfo;
    if (typeof account_id !== 'string' || !account_id || !Number.isSafeInteger(generation) || generation < 0) {
      throw new Error('Runtime account scope unavailable');
    }
    if (this.healthInfo.store_ready === false || (this.healthInfo.store_ready === undefined && this.healthInfo.status !== 'ready')) {
      throw new Error('Runtime library is locked or unavailable');
    }
    this.scope = { account_id, instance_id, generation,
      ...(data_dir !== undefined && { data_dir }), ...(space_id !== undefined && { space_id }) };
    this.expectedScope = { ...this.scope, ...this.expectedScope };
  }

  remember(payload, operation) {
    return this._mutate('POST', '/v1/memories', payload, operation);
  }

  update(id, payload, operation) {
    return this._mutate('PATCH', `/v1/memories/${encodeURIComponent(id)}`, payload, operation);
  }

  async _mutate(method, path, payload, operation) {
    try {
      const body = { ...payload, operation_id: operation, idempotency_key: operation, expected_scope: this.scope };
      return await (method === 'POST' ? this.write(body) : this.request(method, path, body));
    } catch (error) {
      if (error.status === 503 && (PRE_COMMIT_503_PHASES.has(error.problem?.phase) ||
          error.code === 'index_pending' || error.problem?.code === 'index_pending')) {
        error.serverPhase = error.problem?.phase ?? (error.problem?.code === 'index_pending' ? 'index_pending' : error.code);
        error.writeUncertain = false;
        throw error;
      }
      if (!error.writeSubmitted || (!['timeout', 'transport_error', 'aborted', 'invalid_json'].includes(error.code) &&
          !(error.code === 'http_error' && (error.status === 409 || (error.status >= 500 && error.status < 600))))) throw error;
      console.error('Respire write response unavailable:', error.code, error.status ?? null);
      try {
        await this.health();
        const receipt = await this.receipt(operation);
        if (receipt.operation_id !== operation || receipt.outcome !== 'committed' ||
            (receipt.idempotency_key != null && receipt.idempotency_key !== operation) ||
            (method === 'PATCH' && receipt.memory_id !== decodeURIComponent(path.split('/').at(-1)))) {
          throw new Error('Runtime write receipt identity mismatch');
        }
        return { id: receipt.memory_id };
      } catch (receiptError) {
        // A failed receipt lookup cannot make a possibly submitted write safe to retry.
        receiptError.writeUncertain = true;
        receiptError.cause = error;
        throw receiptError;
      }
    }
  }
}
