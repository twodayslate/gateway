`apple-attestation-production.json` is the public Apple App Attest fixture from
[node-app-attest](https://github.com/uebelack/node-app-attest/blob/main/test/fixtures/attestation-production.json),
distributed under the included MIT license. It is used only to verify interoperability
with Apple's certificate chain in the Workers runtime.

`request-signing.json` is shared with the SwiftGateway tests. Both projects verify
the same canonical request digest so their wire formats cannot drift independently.

`request-targets.json` applies URL variations to that request. It covers empty
queries, HTTP query apostrophes, literal and percent-encoded dot segments, trailing
and repeated slashes, and preservation of encoded separators and query ordering.
Keep both fixture files identical in Gateway and SwiftGateway.
