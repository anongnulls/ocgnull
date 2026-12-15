{
  lib,
  stdenvNoCC,
  callPackage,
  bun,
  nodejs,
  sysctl,
  makeBinaryWrapper,
  models-dev,
  ripgrep,
  wayland,
  installShellFiles,
  versionCheckHook,
  writableTmpDirAsHomeHook,
  node_modules ? callPackage ./node_modules.nix { },
}:
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "ocgnull";
  inherit (node_modules) version src;
  inherit node_modules;

  nativeBuildInputs = [
    bun
    nodejs # for patchShebangs node_modules
    installShellFiles
    makeBinaryWrapper
    models-dev
    writableTmpDirAsHomeHook
  ];

  postPatch = ''
    # NOTE: Relax Bun version check to be a warning instead of an error
    substituteInPlace packages/script/src/index.ts \
      --replace-fail 'throw new Error(`This script requires bun@''${expectedBunVersionRange}' \
                     'console.warn(`Warning: This script requires bun@''${expectedBunVersionRange}'
  '';

  configurePhase = ''
    runHook preConfigure

    cp -R ${finalAttrs.node_modules}/. .
    patchShebangs node_modules
    patchShebangs packages/*/node_modules

    runHook postConfigure
  '';

  env.MODELS_DEV_API_JSON = "${models-dev}/dist/_api.json";
  env.OCGNULL_DISABLE_MODELS_FETCH = true;
  env.OCGNULL_VERSION = finalAttrs.version;
  env.OCGNULL_CHANNEL = "prod";
  env.NODE_OPTIONS = "--max-old-space-size=4096";

  buildPhase = ''
    runHook preBuild

    cd ./packages/cli
    bun --bun ./script/build.ts --single --skip-install --skip-ripgrep

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    install -Dm755 dist/cli-*/bin/ocgnull $out/bin/ocgnull
    mkdir -p $out/share/licenses/ocgnull
    cp dist/cli-*/LICENSE dist/cli-*/NOTICE dist/cli-*/THIRD_PARTY_LICENSES.txt $out/share/licenses/ocgnull/
    cp -R dist/cli-*/licenses $out/share/licenses/ocgnull/
    if [ -d dist/cli-*/node_modules/@anthropic-ai/claude-agent-sdk ]; then
      mkdir -p $out/node_modules/@anthropic-ai
      cp -R dist/cli-*/node_modules/@anthropic-ai/claude-agent-sdk $out/node_modules/@anthropic-ai/
    fi

    # OpenTUI dlopens Wayland for clipboard images.
    wrapProgram $out/bin/ocgnull \
      --prefix PATH : ${
        lib.makeBinPath (
          [
            ripgrep
          ]
          # bun runs sysctl to detect if running on rosetta2
          ++ lib.optional stdenvNoCC.hostPlatform.isDarwin sysctl
        )
      } ${lib.optionalString stdenvNoCC.hostPlatform.isLinux ''
        --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath [ wayland ]}
      ''}

    runHook postInstall
  '';

  postInstall = lib.optionalString (stdenvNoCC.buildPlatform.canExecute stdenvNoCC.hostPlatform) ''
    $out/bin/ocgnull --completions bash > ocgnull.bash
    $out/bin/ocgnull --completions zsh > _ocgnull
    $out/bin/ocgnull --completions fish > ocgnull.fish

    installShellCompletion --cmd ocgnull \
      --bash ocgnull.bash \
      --fish ocgnull.fish \
      --zsh _ocgnull
  '';

  nativeInstallCheckInputs = [
    versionCheckHook
    writableTmpDirAsHomeHook
  ];
  doInstallCheck = true;
  versionCheckKeepEnvironment = [ "HOME" "OCGNULL_DISABLE_MODELS_FETCH" ];
  versionCheckProgramArg = "--version";

  passthru = {
    env = finalAttrs.env;
  };

  meta = {
    description = "Isolated coding agent CLI and local web interface";
    homepage = "https://github.com/tenignull/ocgnull";
    license = [
      lib.licenses.mit
      lib.licenses.lgpl21Plus
    ];
    mainProgram = "ocgnull";
    inherit (node_modules.meta) platforms;
  };
})
