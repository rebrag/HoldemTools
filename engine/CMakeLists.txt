# 3.25 for FetchContent_Declare(SYSTEM), which keeps third-party warnings
# from tripping our warnings-as-errors build.
cmake_minimum_required(VERSION 3.25)
project(holdemtools_engine CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# SIMD ISA level. Never hardcode: the dev machine has AVX-512 but the
# deployment server does not. AVX2 is the floor we ship.
set(ENGINE_SIMD "AVX2" CACHE STRING "SIMD ISA level: SSE2 | AVX2 | AVX512")
set_property(CACHE ENGINE_SIMD PROPERTY STRINGS SSE2 AVX2 AVX512)

include(FetchContent)

# doctest 2.4.11 still declares cmake_minimum_required(VERSION 3.0). CMake 4.x
# removed compatibility with < 3.5 and makes that a hard ERROR, so the CI
# runners fail to configure while an older local CMake only warns. This is
# the documented escape hatch; it applies to the fetched dependencies, not to
# this project (which requires 3.24 above). Drop it when doctest ships a
# modern minimum.
set(CMAKE_POLICY_VERSION_MINIMUM 3.5)

# SYSTEM: dependency headers must not be held to our warning settings. We
# enforce warnings-as-errors on OUR code; a compiler upgrade adding a new
# diagnostic inside a third-party header is not a reason for this build to
# fail. (Concretely: MSVC's C5285 fires on doctest.h specializing std::tuple,
# which broke CI on the runner's newer toolset while the older local one
# said nothing.)
FetchContent_Declare(nlohmann_json
  URL https://github.com/nlohmann/json/releases/download/v3.11.3/json.tar.xz
  URL_HASH SHA256=d6c65aca6b1ed68e7a182f4757257b107ae403032760ed6ef121c9d55e81757d
  SYSTEM
)
FetchContent_Declare(doctest
  URL https://github.com/doctest/doctest/archive/refs/tags/v2.4.11.tar.gz
  URL_HASH SHA256=632ed2c05a7f53fa961381497bf8069093f0d6628c5f26286161fbd32a560186
  SYSTEM
)
FetchContent_MakeAvailable(nlohmann_json doctest)

# --- Warning / codegen flags ---------------------------------------------
# MSVC is the primary compiler; code must stay portable to clang-cl and GCC.
# Floating point stays strict everywhere in the solver core: reproducibility
# matters for PioSolver validation. Never add fast-math.
add_library(engine_flags INTERFACE)
if(MSVC)
  # /external:W0 is what actually silences the SYSTEM-marked dependency
  # headers: CMake passes them via /external:I, but MSVC still applies the
  # normal /W4 level to them unless an external level is set.
  target_compile_options(engine_flags INTERFACE
    /permissive- /W4 /WX /EHsc /fp:precise /external:W0)
  target_compile_definitions(engine_flags INTERFACE _CRT_SECURE_NO_WARNINGS)
  if(ENGINE_SIMD STREQUAL "AVX512")
    target_compile_options(engine_flags INTERFACE /arch:AVX512)
  elseif(ENGINE_SIMD STREQUAL "AVX2")
    target_compile_options(engine_flags INTERFACE /arch:AVX2)
  endif() # SSE2 is the MSVC x64 default
else()
  # -ffp-contract=off: GCC and Clang contract a*b+c into a fused multiply-add
  # by default once -march enables FMA (x86-64-v3 does), which rounds once
  # where MSVC's /fp:precise rounds twice. Same source, different bits, and
  # the sampled core's absolute digests caught it on the first CI run. Off
  # keeps every platform on the same arithmetic.
  target_compile_options(engine_flags INTERFACE -Wall -Wextra -Werror -ffp-contract=off)
  if(ENGINE_SIMD STREQUAL "AVX512")
    target_compile_options(engine_flags INTERFACE -march=x86-64-v4)
  elseif(ENGINE_SIMD STREQUAL "AVX2")
    target_compile_options(engine_flags INTERFACE -march=x86-64-v3)
  endif()
endif()

# --- Core library ---------------------------------------------------------
add_library(engine_core STATIC
  src/cli/args.cpp
  src/config/capabilities.cpp
  src/config/config.cpp
  src/game/betting_tree.cpp
  src/game/nlhe_preflop.cpp
  src/game/nlhe_river.cpp
  src/game/plo_river.cpp
  src/game/preflop_tree.cpp
  src/game/public_tree.cpp
  src/eval/hand_eval.cpp
  src/eval/plo_terminal.cpp
  src/eval/terminal.cpp
  src/eval/terminal3.cpp
  src/solver/cfr.cpp
  src/solver/fork_plan.cpp
  src/solver/best_response.cpp
  src/solver/depth_limit.cpp
  src/solver/sampled_cfr.cpp
  src/solver/infoset_indexer.cpp
  src/solver/agents.cpp
  src/solver/memory.cpp
  src/solver/plan.cpp
  src/io/local_store.cpp
  src/io/artifact_writer.cpp
  src/io/checkpoint.cpp
  src/io/artifact_reader.cpp
  src/io/dump_json.cpp
  src/io/dump_streets.cpp
  src/io/spot.cpp
  src/ranges/iso.cpp
  src/util/parallel.cpp
  src/util/build_info.cpp
)
target_include_directories(engine_core PUBLIC src)

# The build id (git commit) stamped into artifact metadata as engine_build.
# A target that runs on EVERY build, so a commit is picked up without a
# reconfigure; the script rewrites the header only when the id changes.
set(ENGINE_GENERATED_DIR "${CMAKE_CURRENT_BINARY_DIR}/generated")
add_custom_target(engine_build_id ALL
  COMMAND "${CMAKE_COMMAND}" "-DENGINE_SOURCE_DIR=${CMAKE_CURRENT_SOURCE_DIR}"
          "-DOUT=${ENGINE_GENERATED_DIR}/engine_build_id.hpp"
          -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/engine_build_id.cmake"
  BYPRODUCTS "${ENGINE_GENERATED_DIR}/engine_build_id.hpp"
  COMMENT "engine build id"
  VERBATIM)
add_dependencies(engine_core engine_build_id)
target_include_directories(engine_core PRIVATE "${ENGINE_GENERATED_DIR}")
target_link_libraries(engine_core PUBLIC nlohmann_json::nlohmann_json engine_flags)

# --- CLI ------------------------------------------------------------------
add_executable(engine src/main.cpp)
target_link_libraries(engine PRIVATE engine_core)

# --- Probes ---------------------------------------------------------------
# Measurement harnesses, not shipped. dl_probe answers "what does truncating
# the tree cost in exploitability, and what does it buy in time".
add_executable(dl_probe tools/depth_limit_probe.cpp)
target_link_libraries(dl_probe PRIVATE engine_core)

# terminal3_bench answers "does the showdown sweep generalize to three seats
# at O(H)", which is what decides whether exact multiway postflop is reachable
# on the vectorized core. Correctness is gated in tests/test_terminal3.cpp.
add_executable(terminal3_bench tools/terminal3_bench.cpp)
target_link_libraries(terminal3_bench PRIVATE engine_core)

# plo_showdown_bench measures what an exact PLO river showdown costs per hand
# and per board, against the hold'em sweep. Correctness is gated in
# tests/test_plo_terminal.cpp.
add_executable(plo_showdown_bench tools/plo_showdown_bench.cpp)
target_link_libraries(plo_showdown_bench PRIVATE engine_core)

# tree_hash fingerprints every field of every node of the 2-seat postflop
# trees. Run it across a revision that touches build_postflop_tree to prove
# the Pio-gated heads-up tree did not move.
add_executable(tree_hash tools/tree_hash.cpp)
target_link_libraries(tree_hash PRIVATE engine_core)

# bucket_probe answers "what does a hand abstraction cost by itself": an
# exact solve projected onto a bucket map and rated by the exact best
# response, swept over bucket counts and feature methods.
add_executable(bucket_probe tools/bucket_probe.cpp)
target_link_libraries(bucket_probe PRIVATE engine_core)

# --- Tests ----------------------------------------------------------------
enable_testing()
add_executable(engine_tests
  tests/test_main.cpp
  tests/test_kuhn.cpp
  tests/test_leduc.cpp
  tests/test_tree.cpp
  tests/test_tree_multiway.cpp
  tests/test_preflop_tree.cpp
  tests/test_terminal.cpp
  tests/test_terminal3.cpp
  tests/test_multiway_terminal.cpp
  tests/test_preflop_game.cpp
  tests/test_memory.cpp
  tests/test_checkpoint.cpp
  tests/test_stop_signal.cpp
  tests/test_artifact_roundtrip.cpp
  tests/test_parallel.cpp
  tests/test_recalc.cpp
  tests/test_iso.cpp
  tests/test_qre.cpp
  tests/test_sampled_kuhn.cpp
  tests/test_sampled_preflop.cpp
  tests/test_sampled_postflop.cpp
  tests/test_multiway_postflop.cpp
  tests/test_team_preflop.cpp
  tests/test_sampled_digest.cpp
  tests/test_abstraction.cpp
  tests/test_sampled_store.cpp
  tests/test_sampled_pinned.cpp
  tests/test_response.cpp
  tests/test_row_ev.cpp
  tests/test_pio_parity.cpp
  tests/test_dump_streets.cpp
  tests/test_capabilities.cpp
  tests/test_plo_cards.cpp
  tests/test_plo_categories.cpp
  tests/test_plo_terminal.cpp
  tests/test_plo_river.cpp
  tests/test_plo_turn.cpp
  tests/test_plo_flop.cpp
  tests/test_plo_multiway.cpp
  tests/test_plo_artifact.cpp
  tests/test_spot.cpp
  tests/test_spot_multiway.cpp
)
target_link_libraries(engine_tests PRIVATE engine_core doctest::doctest)
# PioViewer-generated tree scripts, committed beside the watcher that uses the
# same encoding (tests/test_pio_parity.cpp).
target_compile_definitions(engine_tests PRIVATE
  HT_PIO_TREE_FIXTURES="${CMAKE_CURRENT_SOURCE_DIR}/../watcher/fixtures/pio_trees")
add_test(NAME engine_tests COMMAND engine_tests)
