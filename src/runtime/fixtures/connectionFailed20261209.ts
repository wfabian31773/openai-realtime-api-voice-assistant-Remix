/**
 * THE 2026-12-09 UPSTREAM OUTAGE, 2:26-2:51 PM PT (v313).
 *
 * Every call in the 30 days to 2026-12-10 whose provider close summary
 * carried `providerErrorCode: connection_failed` (type
 * `upstream_voice_backend_error`, first signal `provider_error_event`). All
 * sixteen fell in this window. Ids, lanes, how long the socket had been open
 * when the error arrived, and whether the call left a ticket. Nothing else:
 * no caller data.
 */
export interface ConnectionFailedCall {
  callSid: string;
  lane: string;
  /** ms the socket had been open when the provider's error event arrived. */
  openForMs: number;
  /** Whether a ticket exists for the call (the setup floor files a matched caller). */
  ticket: boolean;
}

const RAW =
  "CA5eb83647a727ad00248984aff7e02953,pcp,1359,N;CA3a18927a263e45c4a9be771ad838d6fb,surgery,3006,T;" +
  "CA91b76bcec554f94cd304db7cec592013,tech,2922,T;CAb198df468e7f6ee0cd3bc260270dd76f,surgery,2879,T;" +
  "CAa32a366208a2a8f6802f1941e91ae23a,tech,3220,T;CA441911d725dc0f070f13661b4d6223b5,surgery,3064,T;" +
  "CAb3d4bc0d5a690321a60c405201aa49bf,optical,2870,T;CA13a33df57825b3bbecbb866a78b790e1,tech,1123,N;" +
  "CA4564fb97d589f57347c100ae9b2b265e,surgery,3131,T;CA5319003235e5e08dd600c41bacc8947c,pcp,3114,T;" +
  "CAef3e8c01daffeeb96e0298188e3a7e25,tech,1309,N;CA5e1dfed7941c82647903c7a4d9da0f82,tech,1742,N;" +
  "CA9eac348b249642f22d4471eb5ca68db5,pcp,958,N;CAecae9b47e77e59673028160fc803d5b3,optical,1591,N;" +
  "CAf89e96650c063b6de1f4ce4ba89c46e4,pcp,2869,T;CA4bd970271309b4492105039ed909eda4,surgery,1526,N";

export const CONNECTION_FAILED_20261209: readonly ConnectionFailedCall[] = RAW.split(";").map((row) => {
  const [callSid, lane, ms, t] = row.split(",");
  return { callSid, lane, openForMs: Number(ms), ticket: t === "T" };
});
