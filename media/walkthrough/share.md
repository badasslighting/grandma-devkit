# Share it

**Release Plugin** goes through the plugin before anyone else does:

1. It lists what could go wrong: loops that freeze the console, notes such as TODO, a missing README.
2. You pick the new version number. It goes into the manifest, the Lua and the name of the zip.
3. You get `dist/Name-1.2.3.zip`, with your README, licence and changelog if there are any.

On grandMA3 you can also make a **protected** release, where the Lua is compiled and cannot be read.
