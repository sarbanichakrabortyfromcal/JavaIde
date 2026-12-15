const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// সুরক্ষা সীমা
const IDLE_TIMEOUT_SEC = 60;      // ইনপুট বা আউটপুট না হলে ৬০ সেকেন্ড পর বন্ধ হবে (প্রতি ইনপুটে রিসেট হবে)
const MAX_TOTAL_SEC = 300;        // একটি প্রোগ্রাম সর্বোচ্চ মোট ৫ মিনিট খোলা থাকতে পারবে
const MAX_OUTPUT_CHARS = 10000;   // সর্বোচ্চ ১০,০০০ অক্ষর প্রিন্ট করতে পারবে

app.get("/", (req, res) => {
  res.send("Interactive Java Compiler Server is Running!");
});

wss.on("connection", (ws) => {
  let javaProcess = null;
  let tempDir = null;
  let idleTimer = null;
  let maxTotalTimer = null;

  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (maxTotalTimer) {
      clearTimeout(maxTotalTimer);
      maxTotalTimer = null;
    }
  };

  const killCurrentProcess = () => {
    clearTimers();
    if (javaProcess) {
      try {
        process.kill(-javaProcess.pid, "SIGKILL");
      } catch (e) {
        try {
          javaProcess.kill("SIGKILL");
        } catch (err) {}
      }
      javaProcess = null;
    }
  };

  ws.on("message", (message) => {
    try {
      const data = JSON.parse(message);

      if (data.type === "run") {
        killCurrentProcess();
        cleanup(tempDir);

        tempDir = fs.mkdtempSync(path.join("/tmp", "java-"));
        const match = data.code.match(/public\s+class\s+([A-Za-z0-9_]+)/);
        const className = match ? match[1] : "Main";
        const filePath = path.join(tempDir, `${className}.java`);

        fs.writeFileSync(filePath, data.code);

        // Google Drive থেকে আসা আগের ডেটা ফাইলগুলো tempDir-এ তৈরি করা
        if (Array.isArray(data.dataFiles)) {
          data.dataFiles.forEach((df) => {
            if (df.name && typeof df.content === "string") {
              const safeName = path.basename(df.name);
              fs.writeFileSync(path.join(tempDir, safeName), df.content);
            }
          });
        }

        // ১. জাভা কোড কম্পাইল করা (কম্পাইলে ১০ সেকেন্ডের টাইমআউট)
        const compile = spawn("timeout", ["-s", "KILL", "10s", "javac", filePath]);
        let compileError = "";

        compile.stderr.on("data", (err) => {
          compileError += err.toString();
        });

        compile.on("close", (code) => {
          if (code !== 0) {
            ws.send(JSON.stringify({ type: "output", text: compileError || "Compilation Error or Timeout!" }));
            ws.send(JSON.stringify({ type: "exit" }));
            cleanup(tempDir);
            return;
          }

          // ২. সরাসরি Java রান করা (cwd: tempDir যোগ করা হয়েছে যাতে data.txt সঠিক ফোল্ডারে তৈরি হয়)
          javaProcess = spawn(
            "java",
            ["-Xmx128m", "-cp", tempDir, className],
            { detached: true, cwd: tempDir }
          );

          let totalOutputChars = 0;
          let isTerminated = false;

          const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              if (!isTerminated) {
                isTerminated = true;
                killCurrentProcess();
                ws.send(JSON.stringify({
                  type: "output",
                  text: `\n\n⚠️ Time Limit Exceeded: No input or activity for ${IDLE_TIMEOUT_SEC}s (or Infinite Loop).\n`
                }));
                ws.send(JSON.stringify({ type: "exit" }));
                cleanup(tempDir);
              }
            }, IDLE_TIMEOUT_SEC * 1000);
          };

          maxTotalTimer = setTimeout(() => {
            if (!isTerminated) {
              isTerminated = true;
              killCurrentProcess();
              ws.send(JSON.stringify({
                type: "output",
                text: `\n\n⚠️ Maximum Session Limit (${MAX_TOTAL_SEC / 60} mins) Reached.\n`
              }));
              ws.send(JSON.stringify({ type: "exit" }));
              cleanup(tempDir);
            }
          }, MAX_TOTAL_SEC * 1000);

          resetIdleTimer();
          javaProcess.resetActivity = resetIdleTimer;

          javaProcess.stdout.on("data", (out) => {
            if (isTerminated) return;

            resetIdleTimer();

            const chunk = out.toString();
            totalOutputChars += chunk.length;

            if (totalOutputChars > MAX_OUTPUT_CHARS) {
              isTerminated = true;
              killCurrentProcess();
              ws.send(JSON.stringify({
                type: "output",
                text: `\n\n⚠️ Output Limit Exceeded: Too much text printed (Infinite Loop?)!\n`
              }));
              ws.send(JSON.stringify({ type: "exit" }));
              cleanup(tempDir);
              return;
            }

            ws.send(JSON.stringify({ type: "output", text: chunk }));
          });

          javaProcess.stderr.on("data", (err) => {
            if (!isTerminated) {
              resetIdleTimer();
              ws.send(JSON.stringify({ type: "output", text: err.toString() }));
            }
          });

          javaProcess.on("close", (exitCode, signal) => {
            if (isTerminated) return;
            isTerminated = true;
            clearTimers();

            // tempDir-এ তৈরি হওয়া .txt বা অন্যান্য ডেটা ফাইলগুলো সংগ্রহ করা
            const generatedFiles = [];
            try {
              const allFiles = fs.readdirSync(tempDir);
              allFiles.forEach((fname) => {
                if (!fname.endsWith(".java") && !fname.endsWith(".class")) {
                  const fullPath = path.join(tempDir, fname);
                  if (fs.statSync(fullPath).isFile()) {
                    generatedFiles.push({
                      name: fname,
                      content: fs.readFileSync(fullPath, "utf8")
                    });
                  }
                }
              });
            } catch (e) {}

            if (generatedFiles.length > 0) {
              ws.send(JSON.stringify({ type: "dataFiles", files: generatedFiles }));
            }

            if (exitCode === 137 || signal === "SIGKILL") {
              ws.send(JSON.stringify({
                type: "output",
                text: `\n\n⚠️ Process terminated (Memory or Time limit exceeded).\n`
              }));
            }

            ws.send(JSON.stringify({ type: "exit" }));
            javaProcess = null;
            cleanup(tempDir);
          });
        });

      } else if (data.type === "input") {
        if (javaProcess && javaProcess.stdin.writable) {
          if (javaProcess.resetActivity) {
            javaProcess.resetActivity();
          }
          javaProcess.stdin.write(data.text + "\n");
        }
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: "output", text: "Server Error: " + e.message }));
    }
  });

  ws.on("close", () => {
    killCurrentProcess();
    cleanup(tempDir);
  });
});

function cleanup(dir) {
  if (dir && fs.existsSync(dir)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {}
  }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
