// ARQX display temporarily disabled — full implementation remains in git history.
import styles from "@/styles/Bridge.module.scss";
import BridgeTabs from "@/components/default/BridgeTabs/BridgeTabs";

function BridgeArqxPage() {
    return (
        <section className={styles.page} aria-label="Bridge ARQX disabled">
            <BridgeTabs />
            <div className={styles.header}>
                <div>
                    <h2>Bridge ARQX</h2>
                    <p>ARQX display is temporarily disabled.</p>
                </div>
            </div>
        </section>
    );
}

export default BridgeArqxPage;
