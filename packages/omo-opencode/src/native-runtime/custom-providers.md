# Custom text-chat providers (server V1)

Use the native project's location on both RPC calls. `momo.customProviders.create`
accepts `{ name, baseURL, models: [{ id, tools, context, output }] }` and returns
the normalized input plus `providerID`. `list({})` returns `{ providers: [...] }`.
Both token limits and the tool-capability declaration are explicit per model.
See `custom-provider-contract.ts` for allowed characters and bounds. Only call
`create` after confirmation. The RPC is a native client configuration interface,
not a model tool; like other OpenCode RPCs it trusts authorized server clients,
not an attested TUI identity.

The provider transform adds new IDs only. Plugin storage is additionally
namespaced by the hash of the absolute OpenCode location directory. A different
location (including a different subdirectory) does not implicitly import the
endpoint. No project file can supply a key through this interface. Models are
text chat, with no published price. Existing catalog discovery and worker/pool
filters still apply. Registration does not select a session model or save a
routing profile.

**Keyless endpoints only.** Do not prompt for a key, advertise `/connect` for
these IDs, or pass `auth`, headers, environment references, or arbitrary
provider settings. There is no `integrationID` or Decisions binding. OpenAI
Decisions is not a selectable routing policy.

On an isolated OpenCode 2.4.2 server, `integration.method.update` created a
previously absent key integration. Native `credential.create` and
`credential.activate` worked; `connection.active` and `connection.resolve`
found the key after restart. This is not project-private secret storage:
the pinned 2.0.24 credential API has no location on create/list/activate,
create and list returned the fixture key, and the raw key bytes were present
in the isolated OpenCode database. The integration list instead exposes
connection metadata. Moving entry to `/connect` would not change the storage
boundary. No production call to these credential APIs is needed for V1.
