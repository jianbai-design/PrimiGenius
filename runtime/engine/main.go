//go:build linux

// Built inside the pinned upstream source tree so its vendored dependencies,
// build tags and storage ABI are identical to the validated engine baseline.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/containers/podman/v5/libpod"
	api "github.com/containers/podman/v5/pkg/api/server"
	"github.com/containers/podman/v5/pkg/domain/entities"
	"github.com/containers/podman/v5/pkg/domain/infra"
	"github.com/containers/podman/v5/pkg/parallel"
	"github.com/containers/podman/v5/version"
	"github.com/sirupsen/logrus"
	"go.podman.io/storage/pkg/reexec"
)

var sourceCommit = "unknown"

const (
	primigeniusAccelRoot  = "/var/lib/primigenius"
	primigeniusScratchDir = "/var/lib/primigenius/scratch"
	primigeniusRlibsDir   = "/var/lib/primigenius/r_libs_mirror"
)

var engineCapabilities = []string{
	"fs-stat",
	"fstrim",
	"scratch",
	"rlibs-mirror",
	"reclaim-memory",
}

func main() {
	if reexec.Init() {
		return
	}
	// Libpod's conmon callbacks invoke os.Executable(). Keep the upstream Linux
	// cleanup helper for these internal callbacks, never for the engine service.
	for i := 1; i+1 < len(os.Args); i++ {
		if (os.Args[i] == "container" && os.Args[i+1] == "cleanup") || (os.Args[i] == "healthcheck" && os.Args[i+1] == "run") {
			if err := syscall.Exec("/usr/bin/podman", append([]string{"podman"}, os.Args[1:]...), os.Environ()); err != nil {
				log.Fatal(err)
			}
		}
	}
	if err := run(); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run() error {
	socket := flag.String("socket", "", "Owned Unix socket")
	showVersion := flag.Bool("version", false, "Print embedded engine identity")
	flag.Parse()
	if *showVersion {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{
			"engine":  "primigenius-libpod",
			"version": version.Version.String(),
			"commit":  sourceCommit,
		})
	}
	path := filepath.Clean(*socket)
	if !strings.HasPrefix(path, "/run/primigenius/") {
		return fmt.Errorf("engine socket must be in /run/primigenius")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	lock, err := os.OpenFile(path+".engine-lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("engine already owns socket: %w", err)
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("refusing to remove non-socket %s", path)
		}
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	logrus.SetOutput(os.Stderr)
	logrus.SetLevel(logrus.WarnLevel)
	_ = syscall.Umask(0077)
	if err := parallel.SetMaxThreads(uint(goruntime.NumCPU()*3 + 1)); err != nil {
		return err
	}
	runtime, err := libpod.NewRuntime(context.Background())
	if err != nil {
		return err
	}
	defer runtime.Shutdown(false)
	runtime.SetRemoteURI("unix://" + path)
	listener, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer listener.Close()
	infra.StartWatcher(runtime)

	reclaimCtx, cancelReclaim := context.WithCancel(context.Background())
	defer cancelReclaim()
	go startIdleCacheReclaimer(reclaimCtx, runtime)

	server, err := api.NewServerWithSettings(runtime, listener, entities.ServiceOptions{Timeout: 0})
	if err != nil {
		return err
	}
	handler := server.Handler
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-PrimiGenius-Engine", sourceCommit)
		if strings.HasPrefix(r.URL.Path, "/primigenius/") {
			if handlePrimigeniusControl(w, r, runtime, server, cancelReclaim) {
				return
			}
		}
		handler.ServeHTTP(w, r)
	})
	return server.Serve()
}

func handlePrimigeniusControl(
	w http.ResponseWriter,
	r *http.Request,
	rt *libpod.Runtime,
	server *api.APIServer,
	cancelReclaim context.CancelFunc,
) bool {
	switch r.URL.Path {
	case "/primigenius/runtime":
		if r.Method != http.MethodGet {
			return false
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"engine":       "primigenius-libpod",
			"version":      version.Version.String(),
			"commit":       sourceCommit,
			"capabilities": engineCapabilities,
		})
		return true

	case "/primigenius/shutdown":
		if r.Method != http.MethodPost {
			return false
		}
		cancelReclaim()
		w.WriteHeader(http.StatusAccepted)
		go func() {
			time.Sleep(100 * time.Millisecond)
			_ = server.Shutdown(true)
		}()
		return true

	case "/primigenius/reclaim-memory":
		if r.Method != http.MethodPost {
			return false
		}
		handleReclaimMemory(w, r, rt)
		return true

	case "/primigenius/fs/statfs":
		if r.Method != http.MethodPost {
			return false
		}
		handleStatfs(w, r)
		return true

	case "/primigenius/fs/fstrim":
		if r.Method != http.MethodPost {
			return false
		}
		handleFstrim(w, r)
		return true

	case "/primigenius/scratch/prepare":
		if r.Method != http.MethodPost {
			return false
		}
		handleScratchPrepare(w, r)
		return true

	case "/primigenius/scratch/cleanup":
		if r.Method != http.MethodPost {
			return false
		}
		handleScratchCleanup(w, r)
		return true

	case "/primigenius/rlibs/probe":
		if r.Method != http.MethodPost {
			return false
		}
		handleRlibsProbe(w, r)
		return true

	case "/primigenius/rlibs/prep":
		if r.Method != http.MethodPost {
			return false
		}
		handleRlibsPrep(w, r)
		return true

	case "/primigenius/rlibs/pre-mutate":
		if r.Method != http.MethodPost {
			return false
		}
		handleRlibsPreMutate(w, r)
		return true

	case "/primigenius/rlibs/commit":
		if r.Method != http.MethodPost {
			return false
		}
		handleRlibsCommit(w, r)
		return true
	}
	return false
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func decodeOptionalJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	defer r.Body.Close()
	err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(dst)
	if errors.Is(err, io.EOF) {
		return nil
	}
	return err
}

func envFlagEnabled(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func envDurationSeconds(name string, defSec, minSec int) time.Duration {
	raw := strings.TrimSpace(os.Getenv(name))
	val := defSec
	if raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil {
			val = parsed
		}
	}
	if val < minSec {
		val = minSec
	}
	return time.Duration(val) * time.Second
}

func envUint64(name string, defVal, minVal uint64) uint64 {
	raw := strings.TrimSpace(os.Getenv(name))
	val := defVal
	if raw != "" {
		if parsed, err := strconv.ParseUint(raw, 10, 64); err == nil {
			val = parsed
		}
	}
	if val < minVal {
		val = minVal
	}
	return val
}

func readReclaimableKB() (cachedKB, sreclaimableKB uint64, err error) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "Cached:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				if v, pErr := strconv.ParseUint(fields[1], 10, 64); pErr == nil {
					cachedKB = v
				}
			}
		} else if strings.HasPrefix(line, "SReclaimable:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				if v, pErr := strconv.ParseUint(fields[1], 10, 64); pErr == nil {
					sreclaimableKB = v
				}
			}
		}
	}
	return cachedKB, sreclaimableKB, scanner.Err()
}

func reclaimPageCache() (beforeKB, afterKB uint64, err error) {
	c1, s1, err := readReclaimableKB()
	if err != nil {
		return 0, 0, err
	}
	beforeKB = c1 + s1
	syscall.Sync()
	if err := os.WriteFile("/proc/sys/vm/drop_caches", []byte("3\n"), 0644); err != nil {
		return beforeKB, beforeKB, err
	}
	c2, s2, _ := readReclaimableKB()
	afterKB = c2 + s2
	return beforeKB, afterKB, nil
}

func activeContainerCount(rt *libpod.Runtime) (int, error) {
	if rt == nil {
		return 0, fmt.Errorf("libpod runtime is nil")
	}
	ctrs, err := rt.GetRunningContainers()
	if err != nil {
		return 0, err
	}
	return len(ctrs), nil
}

func startIdleCacheReclaimer(ctx context.Context, rt *libpod.Runtime) {
	if envFlagEnabled("PRIMIGENIUS_DISABLE_IDLE_CACHE_RECLAIM") {
		return
	}
	idleWindow := envDurationSeconds("PRIMIGENIUS_IDLE_RECLAIM_SECONDS", 45, 15)
	minMiB := envUint64("PRIMIGENIUS_IDLE_RECLAIM_MIN_MIB", 512, 128)
	minKB := minMiB * 1024

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	var idleSince time.Time
	reclaimedThisIdle := false

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			count, err := activeContainerCount(rt)
			if err != nil || count > 0 {
				idleSince = time.Time{}
				reclaimedThisIdle = false
				continue
			}
			if idleSince.IsZero() {
				idleSince = time.Now()
				continue
			}
			if reclaimedThisIdle || time.Since(idleSince) < idleWindow {
				continue
			}
			cachedKB, sreclKB, err := readReclaimableKB()
			if err != nil || (cachedKB+sreclKB) < minKB {
				continue
			}
			before, after, err := reclaimPageCache()
			if err != nil {
				logrus.Warnf("primigenius: idle page cache reclaim failed: %v", err)
				continue
			}
			logrus.Infof("primigenius: reclaimed idle page cache (%d KiB -> %d KiB)", before, after)
			reclaimedThisIdle = true
		}
	}
}

func handleReclaimMemory(w http.ResponseWriter, r *http.Request, rt *libpod.Runtime) {
	var req struct {
		Force bool `json:"force"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"reclaimed": false, "error": err.Error()})
		return
	}
	if !req.Force {
		if count, err := activeContainerCount(rt); err == nil && count > 0 {
			writeJSON(w, http.StatusOK, map[string]any{
				"reclaimed":         false,
				"skipped":           "active_containers",
				"active_containers": count,
			})
			return
		}
	}
	before, after, err := reclaimPageCache()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"reclaimed":             false,
			"before_reclaimable_kb": before,
			"error":                 err.Error(),
		})
		return
	}
	var freed uint64
	if before > after {
		freed = before - after
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"reclaimed":             true,
		"before_reclaimable_kb": before,
		"after_reclaimable_kb":  after,
		"freed_kb":              freed,
	})
}

func doStatfs(path string, fallbackRoot bool) (string, uint64, uint64, uint64, uint64, error) {
	target := filepath.Clean(path)
	if !filepath.IsAbs(target) {
		return "", 0, 0, 0, 0, fmt.Errorf("path must be absolute")
	}
	if fallbackRoot {
		if _, err := os.Stat(target); err != nil {
			target = "/"
		}
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(target, &st); err != nil {
		return target, 0, 0, 0, 0, err
	}
	bsize := uint64(st.Frsize)
	if bsize == 0 {
		bsize = uint64(st.Bsize)
	}
	totalBytes := uint64(st.Blocks) * bsize
	var usedBlocks uint64
	if st.Blocks >= st.Bfree {
		usedBlocks = uint64(st.Blocks - st.Bfree)
	}
	usedBytes := usedBlocks * bsize
	availBytes := uint64(st.Bavail) * bsize
	availKB := availBytes / 1024
	return target, totalBytes, usedBytes, availBytes, availKB, nil
}

func handleStatfs(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path         string `json:"path"`
		FallbackRoot bool   `json:"fallback_root"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if strings.TrimSpace(req.Path) == "" {
		req.Path = "/"
	}
	target, totalB, usedB, availB, availKB, err := doStatfs(req.Path, req.FallbackRoot)
	if err != nil {
		status := http.StatusInternalServerError
		if strings.Contains(err.Error(), "absolute") {
			status = http.StatusBadRequest
		}
		writeJSON(w, status, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":        target,
		"total_bytes": totalB,
		"used_bytes":  usedB,
		"avail_bytes": availB,
		"avail_kb":    availKB,
	})
}

func handleFstrim(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if strings.TrimSpace(req.Path) == "" {
		req.Path = "/"
	}
	target := filepath.Clean(req.Path)
	if !filepath.IsAbs(target) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "path must be absolute"})
		return
	}
	syscall.Sync()
	out, err := exec.CommandContext(r.Context(), "fstrim", "-v", target).CombinedOutput()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":     false,
			"error":  err.Error(),
			"output": string(out),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"output": string(out),
	})
}

func isSafeSegment(s string) bool {
	if s == "" || len(s) > 64 || s == "." || s == ".." {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '_' && c != '.' && c != '-' {
			return false
		}
	}
	return true
}

func isSafePkgName(name string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	if strings.HasPrefix(name, "00LOCK") || strings.HasPrefix(name, ".") {
		return false
	}
	return !strings.ContainsAny(name, "/\\\x00")
}

func validateRlibsMirrorDir(raw string) (string, error) {
	cleaned := filepath.Clean(raw)
	prefix := primigeniusRlibsDir + "/"
	if !strings.HasPrefix(cleaned, prefix) {
		return "", fmt.Errorf("invalid mirror_dir")
	}
	rel := strings.TrimPrefix(cleaned, prefix)
	parts := strings.Split(rel, "/")
	if len(parts) < 2 {
		return "", fmt.Errorf("invalid mirror_dir")
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return "", fmt.Errorf("invalid mirror_dir")
		}
	}
	return cleaned, nil
}

// mkdirAllWithMode creates path and ensures every component under primigeniusAccelRoot
// has 0755 permissions (overriding the engine process's 0077 umask) and sets leafMode on path.
func mkdirAllWithMode(path string, leafMode os.FileMode) error {
	cleaned := filepath.Clean(path)
	if cleaned != primigeniusAccelRoot && !strings.HasPrefix(cleaned, primigeniusAccelRoot+"/") {
		return fmt.Errorf("refusing to create directory outside %s", primigeniusAccelRoot)
	}
	if err := os.MkdirAll(cleaned, 0755); err != nil {
		return err
	}
	if err := os.Chmod(primigeniusAccelRoot, 0755); err != nil {
		return err
	}
	rel := strings.TrimPrefix(cleaned, primigeniusAccelRoot)
	rel = strings.TrimPrefix(rel, "/")
	if rel == "" {
		return os.Chmod(primigeniusAccelRoot, leafMode)
	}
	parts := strings.Split(rel, "/")
	cur := primigeniusAccelRoot
	for i, part := range parts {
		cur = filepath.Join(cur, part)
		mode := os.FileMode(0755)
		if i == len(parts)-1 {
			mode = leafMode
		}
		if err := os.Chmod(cur, mode); err != nil {
			return err
		}
	}
	return nil
}

func sweepStaleScratch(sroot, activeTag string, olderMinutes uint64) {
	entries, err := os.ReadDir(sroot)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-time.Duration(olderMinutes) * time.Minute)
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || name == activeTag || name == "." || name == ".." {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			_ = os.RemoveAll(filepath.Join(sroot, name))
		}
	}
}

func handleScratchPrepare(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Identity          string `json:"identity"`
		RunTag            string `json:"run_tag"`
		MinFreeKB         uint64 `json:"min_free_kb"`
		SkipDf            bool   `json:"skip_df"`
		SweepOlderMinutes uint64 `json:"sweep_older_minutes"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if !isSafeSegment(req.Identity) || !isSafeSegment(req.RunTag) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid identity or run_tag"})
		return
	}
	sroot := filepath.Join(primigeniusScratchDir, req.Identity)
	target := filepath.Join(sroot, req.RunTag)

	if req.SweepOlderMinutes > 0 {
		go sweepStaleScratch(sroot, req.RunTag, req.SweepOlderMinutes)
	}
	if !req.SkipDf && req.MinFreeKB > 0 {
		_, _, _, _, availKB, err := doStatfs(primigeniusAccelRoot, true)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if availKB < req.MinFreeKB {
			writeJSON(w, http.StatusOK, map[string]any{
				"status":   "LOW_SPACE",
				"avail_kb": availKB,
			})
			return
		}
	}
	if err := mkdirAllWithMode(target, 0777|os.ModeSticky); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "SCRATCH_READY",
		"path":   target,
	})
}

func handleScratchCleanup(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Identity string `json:"identity"`
		RunTag   string `json:"run_tag"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if !isSafeSegment(req.Identity) || !isSafeSegment(req.RunTag) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid identity or run_tag"})
		return
	}
	target := filepath.Join(primigeniusScratchDir, req.Identity, req.RunTag)
	if err := os.RemoveAll(target); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func checkMirrorCacheHit(mirrorDir, fingerprint string) bool {
	if fingerprint == "" {
		return false
	}
	if _, err := os.Stat(filepath.Join(mirrorDir, ".sync_incomplete")); err == nil {
		return false
	}
	raw, err := os.ReadFile(filepath.Join(mirrorDir, ".primigenius_sync_fingerprint"))
	if err != nil {
		return false
	}
	return strings.TrimRight(string(raw), "\r\n") == fingerprint
}

func handleRlibsProbe(w http.ResponseWriter, r *http.Request) {
	var req struct {
		MirrorDir   string `json:"mirror_dir"`
		Fingerprint string `json:"fingerprint"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	mirrorDir, err := validateRlibsMirrorDir(req.MirrorDir)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"hit": checkMirrorCacheHit(mirrorDir, req.Fingerprint),
	})
}

func handleRlibsPrep(w http.ResponseWriter, r *http.Request) {
	var req struct {
		MirrorDir   string `json:"mirror_dir"`
		Fingerprint string `json:"fingerprint"`
		MinFreeKB   uint64 `json:"min_free_kb"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	mirrorDir, err := validateRlibsMirrorDir(req.MirrorDir)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if checkMirrorCacheHit(mirrorDir, req.Fingerprint) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "CACHE_HIT"})
		return
	}
	if req.MinFreeKB > 0 {
		_, _, _, _, availKB, err := doStatfs(primigeniusAccelRoot, true)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if availKB < req.MinFreeKB {
			writeJSON(w, http.StatusOK, map[string]any{
				"status":   "LOW_SPACE",
				"avail_kb": availKB,
			})
			return
		}
	}
	if _, err := os.Stat(filepath.Join(mirrorDir, ".sync_incomplete")); err == nil {
		_ = os.RemoveAll(mirrorDir)
	}
	if err := mkdirAllWithMode(mirrorDir, 0755); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	entries, err := os.ReadDir(mirrorDir)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	existing := make(map[string][2]int64)
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".tmp_") {
			_ = os.RemoveAll(filepath.Join(mirrorDir, name))
			continue
		}
		if strings.HasPrefix(name, ".") {
			continue
		}
		fullDir := filepath.Join(mirrorDir, name)
		dinfo, err := os.Stat(fullDir)
		if err != nil || !dinfo.IsDir() {
			continue
		}
		descInfo, err := os.Stat(filepath.Join(fullDir, "DESCRIPTION"))
		if err == nil && descInfo.Mode().IsRegular() {
			existing[name] = [2]int64{descInfo.ModTime().Unix(), descInfo.Size()}
		} else {
			existing[name] = [2]int64{-1, -1}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":   "READY",
		"existing": existing,
	})
}

func handleRlibsPreMutate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		MirrorDir      string   `json:"mirror_dir"`
		MarkIncomplete bool     `json:"mark_incomplete"`
		RemovePackages []string `json:"remove_packages"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	mirrorDir, err := validateRlibsMirrorDir(req.MirrorDir)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	for _, pkg := range req.RemovePackages {
		if !isSafePkgName(pkg) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid package name"})
			return
		}
	}
	_ = os.Remove(filepath.Join(mirrorDir, ".primigenius_sync_fingerprint"))
	if req.MarkIncomplete {
		if err := os.WriteFile(filepath.Join(mirrorDir, ".sync_incomplete"), []byte{}, 0644); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	for _, pkg := range req.RemovePackages {
		if err := os.RemoveAll(filepath.Join(mirrorDir, pkg)); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func handleRlibsCommit(w http.ResponseWriter, r *http.Request) {
	var req struct {
		MirrorDir   string `json:"mirror_dir"`
		Fingerprint string `json:"fingerprint"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	mirrorDir, err := validateRlibsMirrorDir(req.MirrorDir)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	_ = os.Remove(filepath.Join(mirrorDir, ".sync_incomplete"))
	tmpPath := filepath.Join(mirrorDir, ".primigenius_sync_fingerprint.tmp")
	finalPath := filepath.Join(mirrorDir, ".primigenius_sync_fingerprint")
	if err := os.WriteFile(tmpPath, []byte(req.Fingerprint), 0644); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
