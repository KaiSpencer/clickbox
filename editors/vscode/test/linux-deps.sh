#!/bin/sh
# What VS Code needs to start on a CI runner.
set -eu
sudo apt-get update -q
sudo apt-get install -qy --no-install-recommends \
  xvfb xauth libasound2t64 libgbm1 libgtk-3-0t64 libnss3 libxkbfile1
